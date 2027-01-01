import { cgiEnvironment, parseCgi } from './cgi.js';
import { MemoryFs } from './memory-fs.js';
import { compileWasi, runWasi } from './wasi.js';

/** 出力のかたまりを1つにする。 */
export function concat(chunks) {
  const all = new Uint8Array(chunks.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

/** 途中で止まった（trap）理由を、終了コードと文にする。 */
export function runProgram(options) {
  try {
    return { code: runWasi(options) };
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError || error instanceof RangeError)) throw error;
    return { code: 134, message: `プログラムが異常終了しました: ${error.message}` };
  }
}

/**
 * .wasm のプログラムを、CGIのサーバーとして動かす。JavaScriptのサーバーと同じ { fetch } の形で返す。
 * @param remote コンテナのファイル (method, ...args) => Promise
 * @returns {{ fetch(request): Promise<Response>, onFileChange(path): void }}
 */
export async function startWasiServer({ entry, container, port, env = {}, workdir = '/', remote, log }) {
  const module = await compileWasi(await remote('readFile', entry));
  const files = new MemoryFs({ remote, onError: (path, error) => log(`ファイルを保存できません: ${path}（${error.message}）`) });
  await files.load();
  const directory = workdir === '/' ? entry.slice(0, entry.lastIndexOf('/')) || '/' : workdir;
  const name = entry.slice(entry.lastIndexOf('/') + 1);
  let queue = Promise.resolve();

  async function respond(request) {
    await files.refresh();
    const { pathname, search } = new URL(request.url);
    const stdin = new Uint8Array(await request.arrayBuffer());
    const output = [];
    const errors = [];
    const { code, message } = runProgram({
      module, args: [entry], root: files.root, cwd: files.find(directory), stdin,
      env: {
        PWD: directory, ...env,
        ...cgiEnvironment({ method: request.method, path: pathname, search, headers: request.headers, length: stdin.length, container, port }),
      },
      write: (fd, bytes) => (fd === 1 ? output : errors).push(bytes),
    });
    await files.save();
    const text = new TextDecoder().decode(concat(errors)).trimEnd();
    if (text) log(text);
    if (message) log(message);
    const reply = code ? undefined : parseCgi(concat(output));
    if (!reply) {
      log(code ? `${name} が失敗しました（終了コード ${code}）`
        : `${name} の出力がCGIの形ではありません。「Content-Type: text/plain」のような行と、空の行を先に出力してください`);
      return new Response('Internal Server Error\n', { status: 500 });
    }
    const { status, headers, body } = reply;
    return new Response([204, 205, 304].includes(status) ? null : body, { status, headers });
  }

  return {
    onFileChange: (path) => files.markChanged(path),
    // 同じファイルを使うので、1つずつ動かす
    fetch: (request) => {
      const response = queue.then(() => respond(request));
      queue = response.catch(() => {});
      return response;
    },
  };
}
