"""コンテナとPythonのつなぎ。Pyodideの中で動く。"""
import asyncio
import importlib
import inspect
import io
import os
import runpy
import sys
import traceback
import urllib.parse
import urllib.request
import urllib.response
from email.message import Message

NAMES = ("app", "application")
HIDDEN = ("<bridge>", "<frozen ", "/lib/python")


def patch_threads():
    """ブラウザのPythonはスレッドを作れない。スレッドに任せる処理を、その場で実行する。"""
    try:
        import anyio.to_thread
    except ImportError:
        return

    async def run_sync(func, *args, **options):
        return func(*args)

    anyio.to_thread.run_sync = run_sync


def patch_urllib():
    """標準ライブラリの urllib は生の通信を使うので、ブラウザの通信に替える。"""
    import js

    forbidden = {"host", "connection", "content-length", "accept-encoding"}

    def send(request):
        xhr = js.XMLHttpRequest.new()
        xhr.open(request.get_method(), request.full_url, False)
        xhr.responseType = "arraybuffer"
        for name, value in request.header_items():
            if name.lower() not in forbidden:
                xhr.setRequestHeader(name, value)
        data = request.data
        try:
            xhr.send(None if data is None else js.Uint8Array.new(memoryview(data)))
        except Exception as error:
            raise urllib.request.URLError(f"接続できません: {request.full_url}") from error
        headers = Message()
        for line in xhr.getAllResponseHeaders().splitlines():
            name, _, value = line.partition(": ")
            headers[name] = value
        response = urllib.response.addinfourl(
            io.BytesIO(xhr.response.to_bytes()), headers, request.full_url, xhr.status)
        response.msg = xhr.statusText
        return response

    class Http(urllib.request.HTTPHandler):
        def http_open(self, request):
            return send(request)

    handlers = [Http]
    if hasattr(urllib.request, "HTTPSHandler"):
        class Https(urllib.request.HTTPSHandler):
            def https_open(self, request):
                return send(request)
        handlers.append(Https)
    urllib.request.install_opener(urllib.request.build_opener(*handlers))


def describe(error):
    """利用者のコードの所だけを残したエラーの説明。"""
    frames = [f for f in traceback.extract_tb(error.__traceback__) if not f.filename.startswith(HIDDEN)]
    lines = traceback.format_list(frames) + traceback.format_exception_only(error)
    if frames:
        lines.insert(0, "Traceback (most recent call last):\n")
    if isinstance(error, ModuleNotFoundError) and error.name:
        name = error.name.split(".")[0]
        lines.append(f"→ パッケージなら、requirements.txt に {name} と書くか、コンテナの中で pip install {name} と打ってください")
    elif isinstance(error, RuntimeError) and "start new thread" in str(error):
        lines.append("→ ブラウザの中のPythonでは、スレッドを使えません")
    return "".join(lines).rstrip()


def setup(directory):
    os.makedirs(directory, exist_ok=True)
    os.chdir(directory)
    # 起動した時点ではファイルがまだなく、「ない」と覚えられていることがある
    sys.path_importer_cache.clear()
    importlib.invalidate_caches()
    patch_urllib()
    patch_threads()


def load(entry, directory):
    """サーバーのファイルを読み込み、app を探す。"""
    for path in (os.path.dirname(entry), directory):
        if path not in sys.path:
            sys.path.insert(0, path)
    relative = os.path.relpath(entry, directory)[:-3].split("/")
    # uvicorn app.main:app と同じように、相対importも使えるようにする
    name = ".".join(relative) if all(part.isidentifier() for part in relative) else os.path.basename(entry)[:-3]
    module = importlib.import_module(name)
    for attribute in NAMES:
        app = getattr(module, attribute, None)
        if callable(app):
            return app
    raise LookupError(
        f"{os.path.basename(entry)} に app がありません。FastAPIやFlaskの app = ... か、def app(environ, start_response): を書いてください。"
        "1回だけ動かすプログラムなら、コンテナの中で python ファイル名 と打ちます")


def is_asgi(app):
    return inspect.iscoroutinefunction(app if inspect.isfunction(app) else app.__call__)


class Server:
    def __init__(self, app, host, port, log):
        self.app = app
        self.host = host
        self.port = int(port)
        self.log = log
        self.is_asgi = is_asgi(app)
        self.state = {}
        self.tasks = set()

    async def start(self):
        if self.is_asgi:
            await self.lifespan()

    async def lifespan(self):
        """起動時の処理（FastAPIの lifespan）を済ませる。対応していないアプリなら何もしない。"""
        ready = asyncio.get_running_loop().create_future()
        sent = False

        async def receive():
            nonlocal sent
            if sent:
                await asyncio.Event().wait()  # 終わりの合図は送らない。タブごと閉じられるため
            sent = True
            return {"type": "lifespan.startup"}

        async def send(message):
            if ready.done():
                return
            if message["type"] == "lifespan.startup.failed":
                ready.set_exception(RuntimeError(message.get("message") or "起動時の処理に失敗しました"))
            elif message["type"] == "lifespan.startup.complete":
                ready.set_result(None)

        async def run():
            try:
                await self.app({"type": "lifespan", "asgi": {"version": "3.0", "spec_version": "2.0"}, "state": self.state}, receive, send)
            except BaseException:
                pass
            if not ready.done():
                ready.set_result(None)

        self.keep(run())
        await ready

    def keep(self, coroutine):
        task = asyncio.ensure_future(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    async def handle(self, method, path, query, headers, body, on_late):
        """@return [状態番号, [[名前, 値]], 本文]。応答の後に続く処理が終わったら on_late を呼ぶ"""
        headers = [(name.lower(), value) for name, value in headers if name.lower() != "host"]
        headers.insert(0, ("host", f"{self.host}:{self.port}"))
        body = body.to_bytes() if body else b""
        handle = self.handle_asgi if self.is_asgi else self.handle_wsgi
        return await handle(method, path, query, headers, body, on_late)

    async def handle_asgi(self, method, path, query, headers, body, on_late):
        done = asyncio.get_running_loop().create_future()
        status, response_headers, chunks = 500, [], []
        received = False

        async def receive():
            nonlocal received
            if received:
                await done
                return {"type": "http.disconnect"}
            received = True
            return {"type": "http.request", "body": body, "more_body": False}

        async def send(message):
            nonlocal status, response_headers
            if message["type"] == "http.response.start":
                status = message["status"]
                response_headers = [[bytes(k).decode("latin-1"), bytes(v).decode("latin-1")] for k, v in message.get("headers", [])]
            elif message["type"] == "http.response.body":
                chunks.append(bytes(message.get("body", b"")))
                if not message.get("more_body") and not done.done():
                    done.set_result([status, response_headers, b"".join(chunks)])

        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
            "method": method, "scheme": "http", "path": urllib.parse.unquote(path), "raw_path": path.encode("ascii"),
            "query_string": query.encode("ascii"), "root_path": "",
            "headers": [(name.encode("latin-1"), value.encode("latin-1")) for name, value in headers],
            "client": ("127.0.0.1", 0), "server": (self.host, self.port), "state": self.state.copy(),
        }

        async def run():
            try:
                await self.app(scope, receive, send)
            except BaseException as error:
                self.log(f"エラー: {describe(error)}")
            if done.done():
                on_late()
            else:
                done.set_result([500, [["content-type", "text/plain"]], b"Internal Server Error\n"])

        self.keep(run())
        return await done

    async def handle_wsgi(self, method, path, query, headers, body, on_late):
        environ = {
            "REQUEST_METHOD": method, "SCRIPT_NAME": "", "PATH_INFO": urllib.parse.unquote(path, "latin-1"),
            "QUERY_STRING": query, "SERVER_NAME": self.host, "SERVER_PORT": str(self.port), "SERVER_PROTOCOL": "HTTP/1.1",
            "REMOTE_ADDR": "127.0.0.1", "CONTENT_LENGTH": str(len(body)),
            "wsgi.version": (1, 0), "wsgi.url_scheme": "http", "wsgi.input": io.BytesIO(body), "wsgi.errors": sys.stderr,
            "wsgi.multithread": False, "wsgi.multiprocess": False, "wsgi.run_once": False,
        }
        for name, value in headers:
            key = name.upper().replace("-", "_")
            if key == "CONTENT_TYPE":
                environ[key] = value
            elif key != "CONTENT_LENGTH":
                environ[f"HTTP_{key}"] = value
        started = []
        written = []

        def start_response(status, response_headers, exc_info=None):
            started[:] = [int(status.split(" ")[0]), [[name, value] for name, value in response_headers]]
            return written.append

        try:
            result = self.app(environ, start_response)
            try:
                written.extend(result)
            finally:
                if hasattr(result, "close"):
                    result.close()
            return [*started, b"".join(written)]
        except Exception as error:
            self.log(f"エラー: {describe(error)}")
            return [500, [["content-type", "text/plain"]], b"Internal Server Error\n"]


async def create_server(entry, directory, host, port, log):
    server = Server(load(entry, directory), host, port, log)
    await server.start()
    return server


async def run_script(args, directory):
    """python コマンド。 @return 終了コード"""
    args = list(args)
    try:
        if args[0] == "-c":
            sys.argv = ["-c", *args[2:]]
            sys.path.insert(0, directory)
            exec(compile(args[1], "<string>", "exec"), {"__name__": "__main__"})
        elif args[0] == "-m":
            sys.argv = args[1:]
            sys.path.insert(0, directory)
            runpy.run_module(args[1], run_name="__main__", alter_sys=True)
        else:
            sys.argv = args
            sys.path.insert(0, os.path.dirname(os.path.join(directory, args[0])))
            runpy.run_path(os.path.join(directory, args[0]), run_name="__main__")
    except SystemExit as error:
        if isinstance(error.code, str):
            print(error.code, file=sys.stderr)
            return 1
        return error.code or 0
    except BaseException as error:
        print(describe(error), file=sys.stderr)
        return 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
    return 0


async def install(requirements):
    """@return [Pyodideの目録の形のJSON, 入ったパッケージの名前]"""
    import micropip

    await micropip.install(list(requirements))
    return [micropip.freeze(), [name for name in micropip.list() if name != "micropip"]]
