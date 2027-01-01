import { readRuntime } from './runtime.js';
import { describeError, startPython } from './interpreter.js';

/**
 * Pythonのサーバーを起動する。JavaScriptのサーバーと同じ { fetch } の形で返す。
 * @param remote コンテナのファイル (method, ...args) => Promise
 * @returns {{ fetch(request): Promise<Response>, onFileChange(path): void }}
 */
export async function startPythonServer({ entry, container, port, env, workdir, remote, log, ...options }) {
  const { pyodide: version } = await readRuntime({
    exists: (path) => remote('exists', path), readFile: (path, encoding) => remote('readFile', path, encoding),
  });
  const python = await startPython({ version, remote, env, print: (text) => log(text), ...options });
  const { pyodide, files, bridge } = python;
  const directory = workdir && workdir !== '/' ? workdir : entry.slice(0, entry.lastIndexOf('/')) || '/';
  let server;
  try {
    bridge('setup')(directory);
    server = await bridge('create_server')(entry, directory, container, port, log);
  } catch (error) {
    throw new Error(describeError(python, error));
  }
  await files.save();

  return {
    onFileChange: (path) => files.markChanged(path),
    async fetch(request) {
      await files.refresh();
      const { pathname, search } = new URL(request.url);
      const result = await server.handle(
        request.method, pathname, search.slice(1), pyodide.toPy([...request.headers]),
        new Uint8Array(await request.arrayBuffer()), () => files.save(),
      );
      const [status, headers, body] = result.toJs();
      result.destroy();
      await files.save();
      return new Response([101, 204, 205, 304].includes(status) ? null : body, { status, headers });
    },
  };
}
