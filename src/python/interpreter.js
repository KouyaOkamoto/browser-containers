import { EmscriptenFiles } from './emscripten-files.js';
import { PACKAGES_FILE, PYTHON_HOME, WHEELS, packagesUrl, runtimeUrl } from './runtime.js';

// 実行環境そのもののファイルと、一時的なもの。コンテナには写さない
const IGNORED = ['/dev', '/proc', '/tmp', '/lib/python3.14', '/home/pyodide', PYTHON_HOME];
// Pyodideに、コンテナの中のパッケージを取得させるための、実在しないURL
const WHEELS_URL = 'https://wheels.invalid/';

/**
 * Workerの中で、Pythonを1つ起動する。
 * @param remote コンテナのファイル (method, ...args) => Promise。渡さなければ、ファイルもパッケージも入れない
 * @param print 標準出力の1行を受け取る (text, { isError })
 * @returns {{ bridge: (name) => 関数, files?: EmscriptenFiles }}
 */
export async function startPython({ version, remote, env = {}, print, loadPyodide, source }) {
  const packages = remote && await remote('exists', PACKAGES_FILE)
    ? JSON.parse(await remote('readFile', PACKAGES_FILE, 'utf-8')) : undefined;
  const outer = globalThis.fetch;
  if (packages) {
    globalThis.fetch = async (input, options) => (String(input).startsWith(WHEELS_URL)
      ? new Response(await remote('readFile', `${WHEELS}/${String(input).slice(WHEELS_URL.length)}`))
      : outer(input, options));
  }
  loadPyodide ??= (await import(`${runtimeUrl(version)}pyodide.mjs`)).loadPyodide;
  source ??= await (await outer(new URL('./bridge.py', import.meta.url))).text();
  const pyodide = await loadPyodide({
    ...(packages
      ? { lockFileContents: packages.lock, packageBaseUrl: WHEELS_URL, packages: Object.keys(packages.lock.packages) }
      : { packageBaseUrl: packagesUrl(version) }),
    env: { HOME: '/home/pyodide', PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', ...env },
    stdout: (text) => print(text, { isError: false }),
    stderr: (text) => print(text, { isError: true }),
  });
  pyodide.setStdin({ stdin: () => null }); // input() は EOFError になる

  let files;
  if (remote) {
    files = new EmscriptenFiles({
      FS: pyodide.FS,
      remote,
      ignored: IGNORED,
      onError: (path, error) => print(`${path} を保存できませんでした（${error.message}）`, { isError: true }),
    });
    await files.load();
  }
  const scope = pyodide.globals.get('dict')();
  pyodide.runPython(source, { globals: scope, filename: '<bridge>' });
  return { pyodide, files, bridge: (name) => scope.get(name) };
}

/** Pythonの例外を、利用者のコードの所だけにした説明にする。 */
export function describeError({ pyodide, bridge }, error) {
  if (!(error instanceof pyodide.ffi.PythonError)) return error.message;
  return bridge('describe')(pyodide.runPython('import sys; sys.last_exc'));
}
