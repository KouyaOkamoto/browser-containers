// サーバー用Workerの入口。コンテナ内のモジュールを読み込み、fetch(request, ctx) を呼ぶ。
import { FS_METHODS } from '../core/fs-protocol.js';
import { languageOf } from '../core/language.js';
import { WorkerFs } from './worker-fs.js';
import { connectNetwork, serverUrl } from './worker-network.js';

let handler;
let ctx;
const remote = new WorkerFs();
const callFs = (method) => (...args) => remote.call(method, ...args);

const format = (args) => args.map((a) => {
  if (a instanceof Error) return a.stack ?? String(a);
  try {
    return typeof a === 'string' ? a : JSON.stringify(a) ?? String(a);
  } catch {
    return String(a);
  }
}).join(' ');
const log = (...args) => postMessage({ type: 'log', message: format(args) });

let isConsoleOurs = true;
// サーバーのコードが普通に console.log しても、logs で見られるようにする
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    if (isConsoleOurs) log(...args);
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

async function startJavaScript({ source, env }) {
  // Node.js向けの書き方でも環境変数を読めるようにする。browser は、Node.jsと間違えられないための印
  globalThis.process = { env: { ...env }, browser: true };
  const module = await import(source);
  if (typeof module.default?.fetch !== 'function') {
    throw new Error('export default { fetch(request, ctx) {} } の形にしてください');
  }
  return module.default;
}

async function startPython({ entry, container, port, env, workdir }) {
  const { startPythonServer } = await import('../python/server.js');
  return startPythonServer({ entry, container, port, env, workdir, log, remote: (method, ...args) => remote.call(method, ...args) });
}

async function startJava({ entry, container, port, env, workdir }) {
  isConsoleOurs = false; // 利用者の出力は別に届く。consoleに出るのは、CheerpJ自身の記録
  const { startJavaServer } = await import('../java/server.js');
  return startJavaServer({ entry, container, port, env, workdir, log, remote: (method, ...args) => remote.call(method, ...args) });
}

async function startWasm({ entry, container, port, env, workdir }) {
  const { startWasiServer } = await import('../wasi/server.js');
  return startWasiServer({ entry, container, port, env, workdir, log, remote: (method, ...args) => remote.call(method, ...args) });
}

const STARTERS = { javascript: startJavaScript, python: startPython, java: startJava, wasm: startWasm };

/** プログラムを最初から動かす。実行環境を起動したまま動かし直せる言語（Java）だけが使う。 */
async function startProgram() {
  try {
    await handler.start();
    postMessage({ type: 'listening' });
  } catch (error) {
    // 直して保存すれば動かし直せるので、Workerは残してもらう
    postMessage({ type: 'failed', message: error.message, isReloadable: true });
  }
}

/** サーバーが自分の名前や / から始まるパスで書いた移動先を、ブラウザから届くURLに直す。 */
function fixLocation(response) {
  const location = response.headers.get('location');
  if (!location || !(response.status >= 300 && response.status < 400)) return [...response.headers];
  const own = `http://${ctx.container}:${ctx.port}`;
  const target = new URL(location, `${own}/`);
  const isOwn = target.origin === own && (location.startsWith('/') || location.startsWith(own)) && !location.startsWith('/@');
  return [...response.headers].map(([name, value]) => (
    name === 'location' && isOwn ? [name, serverUrl(ctx.container, ctx.port, target.pathname + target.search + target.hash).href] : [name, value]));
}

async function init(message) {
  try {
    ctx = createContext(message);
    connectNetwork(message.container);
    handler = await STARTERS[languageOf(message.entry).name](message);
  } catch (error) {
    postMessage({ type: 'failed', message: explain(String(error?.message ?? error)) });
    return;
  }
  if (handler.start) await startProgram();
  else postMessage({ type: 'listening' });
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
    reply: { status: response.status, headers: fixLocation(response), body },
  }, body ? [body] : []);
}

self.onmessage = ({ data }) => {
  if (data.type === 'init') init(data);
  else if (data.type === 'reload') startProgram();
  else if (data.type === 'request') respond(data);
  else if (data.type === 'fs-result') remote.settle(data);
  else if (data.type === 'fs-change') handler?.onFileChange?.(data.path);
};
