// 各タブの fetch を横取りし、/@<コンテナ名>/<ポート>/... を該当するコンテナのタブへ渡す。
// いつ止められても困らないよう、メモリには状態を持たない（接続中のDBを除く）。
import { emit } from './src/core/events.js';
import { listAlive } from './src/core/locks.js';
import { addReloader } from './src/core/reload.js';
import { IdbStore } from './src/core/store-idb.js';

const TIMEOUT = 10_000;
// Pythonなどは、起動に数秒かかる。起動中だと分かったら、ここまで待つ
const START_TIMEOUT = 60_000;
const SCOPE = new URL('./', self.location.href);
const SERVER = /^@([a-z0-9][a-z0-9_.-]*)\/(\d+)(\/.*)?$/;
// コンテナの中のターミナルから送るときに、送信元の名前を伝えるヘッダー
const SENDER_HEADER = 'x-container-from';
// サーバーのソースを、コンテナのファイルシステムから import するための内部用の経路
const SOURCE = /^@@fs\/([0-9a-f]+)(\/.*)$/;

// Pythonなどの実行環境。取得はページが済ませ、ここでは保存したものを返すだけ（src/python/runtime.js）
const RUNTIME = /^@@runtime\//;

let store;
const openStore = () => (store ??= IdbStore.open().catch((error) => { store = undefined; throw error; }));

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const [port] = event.ports;
  if (event.data?.type === 'claim') {
    event.waitUntil(self.clients.claim().then(() => port.postMessage(true)));
  } else if (event.data?.type === 'whoami') {
    port.postMessage(event.source.id);
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // fetch("/@api/...") のような絶対パスは、サブパスで配信していても受け付ける
  const path = url.pathname.startsWith(SCOPE.pathname + '@')
    ? url.pathname.slice(SCOPE.pathname.length)
    : url.pathname.slice(1);
  const source = SOURCE.exec(path);
  if (source) return event.respondWith(readSource(source[1], decodeURIComponent(source[2])));
  if (RUNTIME.test(path)) {
    event.respondWith(caches.match(url.href).then((found) => found ?? failure(404, 'runtime', '実行環境がありません')));
    return;
  }
  const server = SERVER.exec(path);
  if (server) {
    const [, name, port, rest = '/'] = server;
    event.respondWith(forward(event, name, Number(port), rest + url.search));
    return;
  }

  // コンテナの画面の中の /style.css や /about のような絶対パスを、そのコンテナに届ける
  if (event.request.mode === 'navigate') {
    const page = containerPage(event.request.referrer);
    // 307ならフォームの送信内容も引き継がれる
    if (page) event.respondWith(Response.redirect(new URL(`@${page.name}/${page.port}${url.pathname}${url.search}`, SCOPE), 307));
  } else if (event.clientId) {
    event.respondWith(fetchAsset(event, url));
  }
});

/** URLがコンテナの画面なら { name, port } を返す。 */
function containerPage(href) {
  if (!href?.startsWith(SCOPE.href)) return undefined;
  const match = SERVER.exec(new URL(href).pathname.slice(SCOPE.pathname.length));
  return match ? { name: match[1], port: Number(match[2]) } : undefined;
}

async function fetchAsset(event, url) {
  const page = containerPage((await self.clients.get(event.clientId))?.url);
  return page ? forward(event, page.name, page.port, url.pathname + url.search) : fetch(event.request);
}

const failure = (status, code, message) => new Response(`${message}\n`, {
  status,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'x-container-error': code },
});

async function findClient(containerId) {
  const alive = (await listAlive()).get(containerId);
  return alive && self.clients.get(alive.clientId);
}

/** タブに依頼し、返事を待つ。時間内に返らなければ undefined。 */
function ask(client, message, transfer = []) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const giveUp = () => { port1.close(); resolve(undefined); };
    let timer = setTimeout(giveUp, TIMEOUT);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data.isStarting) {
        timer = setTimeout(giveUp, START_TIMEOUT);
        return;
      }
      port1.close();
      resolve(data);
    };
    client.postMessage(message, [port2, ...transfer]);
  });
}

/** 送信元。コンテナのサーバーなら「web:8080」、コンテナのターミナルなら「web」、ページや管理画面なら「browser」。 */
async function describeSender(clientId) {
  // ページを開く通信では clientId が空文字になる
  const client = clientId ? await self.clients.get(clientId) : undefined;
  if (!client) return 'browser';
  const url = new URL(client.url);
  if (!/\/(server|job)-worker\.js$/.test(url.pathname) || !url.searchParams.get('container')) return 'browser';
  return [url.searchParams.get('container'), url.searchParams.get('port')].filter(Boolean).join(':');
}

/** 送信元がComposeのコンテナなら、同じプロジェクトのサービス名を優先して、呼ばれたコンテナを探す。 */
async function resolve(name, sender) {
  const store = await openStore();
  const project = sender && (await store.findContainer(sender))?.compose?.project;
  const sibling = project && await store.findContainer(`${project}-${name}`);
  return sibling && sibling.compose?.project === project ? sibling : store.findContainer(name);
}

async function forward({ request, clientId }, calledName, port, path) {
  const from = request.headers.get(SENDER_HEADER) ?? await describeSender(clientId);
  // コンテナの画面から出た通信は、表示上はブラウザからだが、名前はそのコンテナの側で解決する
  const sender = from === 'browser'
    ? containerPage(clientId ? (await self.clients.get(clientId))?.url : request.referrer)?.name
    : from.split(':')[0];
  let container;
  let response;
  try {
    container = await resolve(calledName, sender);
  } catch (error) {
    response = failure(502, 'gateway', `転送に失敗しました: ${error.message}`);
  }
  const name = container?.name ?? calledName;
  const isPage = request.mode === 'navigate' && request.method === 'GET';
  // 開き直したときにも同じコンテナに届くよう、画面のURLは本当の名前にする
  if (isPage && name !== calledName) return Response.redirect(new URL(`@${name}/${port}${path}`, SCOPE), 307);

  // id で、同時に流れるリクエストとレスポンスの対応を取れる
  const target = { id: crypto.randomUUID(), from, container: name, port, method: request.method, path };
  const started = performance.now();
  emit('net.request', target);
  response ??= await dispatch(request, container, name, port, path).catch((error) => (
    failure(502, 'gateway', `転送に失敗しました: ${error.message}`)
  ));
  emit('net.response', {
    ...target,
    status: response.status,
    error: response.headers.get('x-container-error') ?? undefined,
    ms: Math.round(performance.now() - started),
  });
  // フォームの送信結果は、読み直すと再送信になるので対象にしない
  return isPage ? addReloader(response, { container: name, port }) : response;
}

async function dispatch(request, container, name, port, path) {
  if (!container) return failure(502, 'name-not-found', `${name} という名前のコンテナはありません`);
  const client = await findClient(container.id);
  if (!client) return failure(502, 'not-running', `${name} は停止しています`);
  const body = ['GET', 'HEAD'].includes(request.method) ? null : await request.arrayBuffer();
  const reply = await ask(client, {
    type: 'request',
    id: container.id,
    port,
    request: { method: request.method, path, headers: [...request.headers].filter(([key]) => key !== SENDER_HEADER), body },
  }, body ? [body] : []);
  if (!reply) return failure(504, 'timeout', `${name}:${port} が時間内に応答しません`);
  if (reply.error) return failure(502, reply.error.code, reply.error.message);
  return new Response(reply.body, { status: reply.status, headers: reply.headers });
}

async function readSource(containerId, path) {
  const client = await findClient(containerId);
  const reply = client && await ask(client, { type: 'source', id: containerId, path });
  if (!reply || reply.error) {
    return failure(404, 'source', reply?.error?.message ?? 'コンテナが応答しません');
  }
  // import data from './x.json' with { type: 'json' } のために、JSONだけは区別する
  const type = path.endsWith('.json') ? 'application/json' : 'text/javascript; charset=utf-8';
  return new Response(reply.body, {
    headers: { 'content-type': type, 'cache-control': 'no-store' },
  });
}
