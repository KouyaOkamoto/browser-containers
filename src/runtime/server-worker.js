// サーバー用Workerの入口。コンテナ内のモジュールを読み込み、fetch(request, ctx) を呼ぶ。
import { FS_METHODS } from '../core/fs-protocol.js';

let nextId = 0;
const pendingFs = new Map();
let handler;
let ctx;

const callFs = (method) => (...args) => new Promise((resolve, reject) => {
  const id = nextId++;
  pendingFs.set(id, { resolve, reject });
  postMessage({ type: 'fs', id, method, args });
});

const format = (args) => args.map((a) => {
  if (a instanceof Error) return a.stack ?? String(a);
  try {
    return typeof a === 'string' ? a : JSON.stringify(a) ?? String(a);
  } catch {
    return String(a);
  }
}).join(' ');
const log = (...args) => postMessage({ type: 'log', message: format(args) });

// サーバーのコードが普通に console.log しても、logs で見られるようにする
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    log(...args);
  };
}

function createContext({ container, port }) {
  return Object.freeze({
    container,
    port,
    fs: Object.freeze(Object.fromEntries(FS_METHODS.map((name) => [name, callFs(name)]))),
    log,
  });
}

async function init(message) {
  try {
    ctx = createContext(message);
    const module = await import(message.source);
    if (typeof module.default?.fetch !== 'function') {
      throw new Error('export default { fetch(request, ctx) {} } の形にしてください');
    }
    handler = module.default;
    postMessage({ type: 'listening' });
  } catch (error) {
    postMessage({ type: 'failed', message: String(error?.message ?? error) });
  }
}

async function respond({ id, url, init: requestInit }) {
  let response;
  try {
    response = await handler.fetch(new Request(url, requestInit), ctx);
    if (!(response instanceof Response)) throw new Error('fetch は Response を返してください');
  } catch (error) {
    ctx.log(`エラー: ${error?.stack ?? error}`);
    response = new Response('Internal Server Error\n', { status: 500 });
  }
  const body = response.body ? await response.arrayBuffer() : null;
  postMessage({
    type: 'response',
    id,
    reply: { status: response.status, headers: [...response.headers], body },
  }, body ? [body] : []);
}

self.onmessage = ({ data }) => {
  if (data.type === 'init') init(data);
  else if (data.type === 'request') respond(data);
  else if (data.type === 'fs-result') {
    const { resolve, reject } = pendingFs.get(data.id);
    pendingFs.delete(data.id);
    if (data.error) reject(Object.assign(new Error(data.error.message), { code: data.error.code }));
    else resolve(data.value);
  }
};
