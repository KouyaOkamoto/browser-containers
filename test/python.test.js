// PythonのつなぎをNode.jsの中のPyodideで試す。ブラウザでしか動かない部分は python-browser.test.js で試す。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadPyodide } from 'pyodide';
import { invokeFs } from '../src/core/fs-protocol.js';
import { buildImage } from '../src/core/image.js';
import { OverlayFS } from '../src/core/overlay-fs.js';
import { MemoryStore } from '../src/core/store-memory.js';
import { parseCommand } from '../src/dockerfile/build.js';
import { readProject } from '../src/folder/project.js';
import { parseRequirement, parseRequirements } from '../src/python/pip.js';
import { startPythonServer } from '../src/python/server.js';

const source = await readFile(new URL('../src/python/bridge.py', import.meta.url), 'utf-8');

/** files を持つコンテナで、entry をサーバーとして動かす。 */
async function serve(files, { entry = '/app/main.py', ...options } = {}) {
  const store = new MemoryStore();
  const { layers } = await buildImage(store, {
    ref: 'x', files: { '/usr/lib/python/runtime.json': '{"python":"3.14","pyodide":"314.0.8"}', ...files },
  });
  let server;
  const fs = await OverlayFS.open({
    store, containerId: 'c', layerIds: layers, emit: (type, { path }) => server?.onFileChange(path),
  });
  const logs = [];
  const remote = async (method, ...args) => structuredClone(await invokeFs(fs, method, args));
  server = await startPythonServer({
    entry, container: 'api', port: 8000, workdir: '/app', remote, log: (text) => logs.push(text), loadPyodide, source, ...options,
  });
  const call = async (path, init) => {
    const response = await server.fetch(new Request(`http://api:8000${path}`, init));
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  return { fs, logs, call, changes: async () => (await store.listUpper('c')).map(({ path, type }) => (type === 'whiteout' ? `-${path}` : path)).sort() };
}

test('WSGIのアプリを動かし、ファイルを双方向に写す', async () => {
  const { fs, call, logs, changes } = await serve({
    '/app/main.py': `
import os, helper
print("started", os.environ["NAME"], os.getcwd())
def app(environ, start_response):
    path = environ["PATH_INFO"]
    if path == "/write":
        os.makedirs("out/deep"); open("out/deep/a.txt", "w").write("A")
        open("same.txt", "w").write("xyz")
        os.remove("gone.txt"); os.rename("dir", "moved")
    elif path == "/boom": helper.boom()
    elif path == "/read": 
        start_response("200 OK", []); return [open("same.txt", "rb").read(), str(os.path.exists("moved/b.txt")).encode()]
    start_response("201 Created", [("X-A", "1"), ("X-A", "2")])
    return [repr((path, environ["QUERY_STRING"], environ["HTTP_X_B"] if "HTTP_X_B" in environ else None, environ["HTTP_HOST"], environ["wsgi.input"].read())).encode()]
`,
    '/app/helper.py': 'def boom():\n    raise ValueError("だめ")\n',
    '/app/gone.txt': '1', '/app/same.txt': 'abc', '/app/dir/b.txt': '2',
  }, { env: { NAME: '日本' } });
  assert.deepEqual(logs, ['started 日本 /app']);
  assert.deepEqual(await changes(), []); // 起動しただけでは、何も変わったことにならない

  const posted = await call('/%E3%81%82?q=1', { method: 'POST', body: 'hi', headers: { 'x-b': 'b' } });
  assert.deepEqual([posted.status, posted.headers.get('x-a')], [201, '1, 2']);
  assert.equal(posted.text, `('/${Buffer.from('あ').toString('latin1').replace(/[\x80-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16)}`)}', 'q=1', 'b', 'api:8000', b'hi')`);

  await call('/write');
  assert.deepEqual(await changes(), ['-/app/dir', '-/app/gone.txt', '/app/moved', '/app/moved/b.txt', '/app/out', '/app/out/deep', '/app/out/deep/a.txt', '/app/same.txt']);
  assert.equal(await fs.readFile('/app/same.txt', 'utf-8'), 'xyz');

  await fs.writeFile('/app/same.txt', '外から');
  await fs.rm('/app/moved', { recursive: true });
  assert.equal((await call('/read')).text, '外からFalse');

  assert.equal((await call('/boom')).status, 500);
  assert.match(logs.at(-1), /^エラー: Traceback.*\n {2}File "\/app\/main\.py"[^]*File "\/app\/helper\.py", line 2[^]*ValueError: だめ$/);
  assert.doesNotMatch(logs.at(-1), /bridge/);
});

test('ASGIのアプリを動かし、応答の後の処理も保存する', async () => {
  const { fs, call, logs } = await serve({
    '/app/pkg/main.py': `
import asyncio, json
import anyio.to_thread
from .part import NAME
async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        assert (await receive())["type"] == "lifespan.startup"
        scope["state"]["ready"] = True
        await send({"type": "lifespan.startup.complete"})
        await receive()
    if scope["path"] == "/boom": raise KeyError("x")
    body = (await receive())["body"].decode()
    threaded = await anyio.to_thread.run_sync(lambda a: a + 1, 1)
    also = await asyncio.to_thread(lambda: 5)
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": json.dumps([NAME, body, threaded, also, scope["state"]]).encode(), "more_body": True})
    await send({"type": "http.response.body", "body": b"\\n"})
    await asyncio.sleep(0.05)
    open("/app/late.txt", "w").write("late")
`,
    '/app/pkg/part.py': 'NAME = "part"',
    // 本物の anyio と同じ場所に、スレッドを使おうとして失敗する関数を置く
    '/app/anyio/__init__.py': '',
    '/app/anyio/to_thread.py': 'async def run_sync(*args): raise RuntimeError("thread")',
    '/app/sitecustomize.py': '',
  }, { entry: '/app/pkg/main.py', env: { PYTHONPATH: '/app' } });
  const { text, headers } = await call('/', { method: 'PUT', body: 'B' });
  assert.deepEqual([JSON.parse(text), headers.get('content-type')], [['part', 'B', 2, 5, { ready: true }], 'application/json']);
  assert.equal(await fs.exists('/app/late.txt'), false);
  for (let i = 0; i < 100 && !await fs.exists('/app/late.txt'); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await fs.readFile('/app/late.txt', 'utf-8'), 'late');
  assert.equal((await call('/boom')).status, 500);
  assert.match(logs.at(-1), /KeyError: 'x'/);
});

test('起動できない理由を、利用者のコードの行で知らせる', async () => {
  for (const [code, pattern] of [
    ['import nothing', /main\.py", line 1[^]*pip install nothing/], ['def f(:', /main\.py", line 1[^]*SyntaxError/], ['x = 1', /app がありません/],
    ['async def app(scope, r, s):\n    await s({"type": "lifespan.startup.failed", "message": "DBなし"})', /DBなし/],
  ]) await assert.rejects(serve({ '/app/main.py': code }), pattern, code);
});

test('requirements.txt を読む', () => {
  assert.deepEqual(parseRequirements('# a\nfastapi[standard]>=0.1  # b\n\nFlask==3.0\r\nuvicorn[standard]\nsqlalchemy[asyncio]'),
    ['fastapi>=0.1', 'Flask==3.0', 'uvicorn', 'sqlalchemy[asyncio]']);
  for (const text of ['-r other.txt', '-e .', 'git+https://x/y', 'a @ https://x/a.whl', './a']) assert.throws(() => parseRequirements(text), /対応していません/, text);
  assert.throws(() => parseRequirement(''));
});

test('CMD からサーバーのファイルとポートを読む', () => {
  const parse = (line) => { const { file, port } = parseCommand(line.split(' ')); return [file, port]; };
  assert.deepEqual(parse('python main.py'), ['main.py', undefined]);
  assert.deepEqual(parse('uvicorn app.main:app --host 0.0.0.0 --port 80'), ['app/main.py', '80']);
  assert.deepEqual(parse('fastapi run main.py --port 81'), ['main.py', '81']);
  assert.deepEqual(parse('node a.ts'), ['a.ts', undefined]);
  for (const line of ['uvicorn main:api', 'uvicorn main', 'python', 'python -m http.server', 'uvicorn main:app --port x', 'node a.js b']) assert.throws(() => parse(line), undefined, line);
});

test('フォルダーの main.py を、Pythonのサーバーにする', async () => {
  const files = (entries) => new Map(Object.entries(entries).map(([path, text]) => [path, new File([text], path)]));
  assert.deepEqual(await readProject(files({ 'main.py': '', 'index.html': '' })), { from: 'python', servers: { 8000: '/app/main.py' } });
  assert.equal((await readProject(files({ 'container.json': '{"servers":{"80":"a.py"}}', 'a.py': '' }))).from, 'python');
});
