// CheerpJ（ブラウザの中のJVM）を動かすWorker。Javaの側の Native.java と対になる。
/* global cheerpjInit, cheerpjRunMain, cheerpOSAddStringFile */
importScripts('https://cjrtnc.leaningtech.com/5.1/loader.js');

const encoder = new TextEncoder();
const servers = new Map(); // ポート → { requests, wake }
const waiting = new Map(); // リクエストの番号 → { body, resolve }
let lastId = 0;
let sources;
let wakeLauncher;
let fetched;

function stopServers() {
  for (const server of servers.values()) {
    server.isStopped = true;
    server.wake?.();
  }
  servers.clear();
}

const parseHeaders = (text) => text.split('\n').filter(Boolean).map((line) => {
  const at = line.indexOf(': ');
  return [line.slice(0, at), line.slice(at + 2)];
});

const natives = {
  async Java_bridge_Native_sources() {
    while (!sources) await new Promise((resolve) => { wakeLauncher = resolve; });
    const given = sources;
    sources = undefined;
    return given;
  },
  async Java_bridge_Native_mark(lib, name) { postMessage({ type: 'mark', name }); },
  async Java_bridge_Native_print(lib, text, isError) { postMessage({ type: 'print', text, isError: Boolean(isError) }); },

  async Java_bridge_Native_listening(lib, port) {
    servers.set(port, { requests: [] });
    postMessage({ type: 'listening', port });
  },
  async Java_bridge_Native_next(lib, port) {
    const server = servers.get(port);
    while (server && !server.isStopped && !server.requests.length) {
      await new Promise((resolve) => { server.wake = resolve; });
    }
    return server && !server.isStopped ? server.requests.shift() : null;
  },
  async Java_bridge_Native_body(lib, id) { return new Int8Array(waiting.get(id).body); },
  async Java_bridge_Native_reply(lib, id, status, headers, body) {
    waiting.get(id)?.resolve({ status, headers: parseHeaders(headers), body: new Uint8Array(body) });
    waiting.delete(id);
  },

  async Java_bridge_Native_fetch(lib, url, method, headers, body) {
    try {
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const response = await fetch(url, { method, headers: parseHeaders(headers), body: hasBody ? new Uint8Array(body) : undefined });
      fetched = new Int8Array(await response.arrayBuffer());
      return response.status;
    } catch {
      fetched = new Int8Array(0);
      return 0;
    }
  },
  async Java_bridge_Native_fetched() { return fetched; },
};

/** Javaのサーバーにリクエストを渡す。 */
function request(port, { method = 'GET', path = '/', headers = {}, body = '' }) {
  const server = servers.get(port);
  if (!server) return Promise.reject(new Error(`connection-refused: ${port} 番のサーバーは動いていません`));
  const id = lastId++;
  return new Promise((resolve) => {
    waiting.set(id, { body: encoder.encode(body).buffer, resolve });
    server.requests.push([id, method, path, ...Object.entries(headers).map((pair) => pair.join(': '))].join('\n'));
    server.wake?.();
  });
}

async function start() {
  await cheerpjInit({
    version: 21,
    status: 'none',
    natives,
    javaProperties: ['com.sun.net.httpserver.HttpServerProvider=bridge.Provider', 'user.dir=/files/app'],
  });
  const jar = await fetch(new URL('bridge.jar', self.location.href));
  cheerpOSAddStringFile('/str/bridge.jar', new Uint8Array(await jar.arrayBuffer()));
  await cheerpjRunMain('bridge.Launcher', '/str/bridge.jar');
}

self.onmessage = async ({ data }) => {
  if (data.type === 'run') {
    stopServers();
    sources = data.sources;
    wakeLauncher?.();
  } else if (data.type === 'request') {
    try {
      const response = await request(data.port, data);
      postMessage({ type: 'response', id: data.id, ...response, body: new TextDecoder().decode(response.body) });
    } catch (error) {
      postMessage({ type: 'response', id: data.id, error: error.message });
    }
  }
};
start().catch((error) => postMessage({ type: 'print', text: `起動できませんでした: ${error?.message ?? error}\n`, isError: true }));
