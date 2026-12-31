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

function createContext({ container, port, env }) {
  return Object.freeze({
    container,
    port,
    env: Object.freeze({ ...env }),
    fs: Object.freeze(Object.fromEntries(FS_METHODS.map((name) => [name, callFs(name)]))),
    log,
    // 付属の静的サーバー用。TypeScriptやJSXを変換して読む
    loadPageModule: callFs('loadPageModule'),
  });
}

/** fetch('http://api:3000/users') のような、Dockerと同じ書き方でもコンテナを呼べるようにする。 */
function resolveContainerUrl(input, self) {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  const isContainer = url.protocol === 'http:' && url.origin !== location.origin && /^[a-z0-9][a-z0-9_-]*$/.test(url.hostname);
  if (!isContainer) return input;
  const name = url.hostname === 'localhost' ? self : url.hostname;
  const target = new URL(`../../@${name}/${url.port || 80}${url.pathname}${url.search}`, import.meta.url);
  return input instanceof Request ? new Request(target, input) : target;
}

const NODE_MODULES = new Set(['assert', 'buffer', 'child_process', 'crypto', 'events', 'fs', 'fs/promises',
  'http', 'https', 'net', 'os', 'path', 'process', 'stream', 'url', 'util', 'worker_threads', 'zlib']);

/** import に失敗したとき、次に何をすればよいかを添える。 */
function explain(message) {
  const specifier = /resolve module specifier ['"]([^'"]+)['"]/.exec(message)?.[1];
  if (!specifier) return message;
  if (NODE_MODULES.has(specifier)) return `${message}\n→ Node.jsの標準機能（${specifier}）は使えません`;
  const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
  return `${message}\n→ パッケージなら、コンテナの中で npm install ${name} と打つか、package.json の dependencies に書いてください（Node.js専用のものは動きません）`;
}

async function init(message) {
  try {
    ctx = createContext(message);
    // Node.js向けの書き方でも環境変数を読めるようにする。browser は、Node.jsと間違えられないための印
    globalThis.process = { env: { ...message.env }, browser: true };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => originalFetch(resolveContainerUrl(input, message.container), options);
    const module = await import(message.source);
    if (typeof module.default?.fetch !== 'function') {
      throw new Error('export default { fetch(request, ctx) {} } の形にしてください');
    }
    handler = module.default;
    postMessage({ type: 'listening' });
  } catch (error) {
    postMessage({ type: 'failed', message: explain(String(error?.message ?? error)) });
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
