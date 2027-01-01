// CheerpJ（ブラウザの中で動くJVM）を起動して、コンテナのファイルや通信とつなぐ。module でないWorkerの中で使う。
// CheerpJはライセンスの都合で手元に保存できないので、毎回、配布元から読み込む（ブラウザのキャッシュは効く）。
/* global cheerpjInit, cheerpjRunMain, cheerpOSAddStringFile, importScripts */

/** Javaの側から見た作業フォルダー。相対パスの基準は、ここから変えられない。 */
const MIRROR = '/files';
const PREFIX = 'bc:java:';
const encoder = new TextEncoder();
const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';

const parseHeaders = (text) => text.split('\n').filter(Boolean).map((line) => {
  const at = line.indexOf(': ');
  return [line.slice(0, at), line.slice(at + 2)];
});
const formatHeaders = (headers) => [...headers].map((pair) => pair.join(': ')).join('\n');

/**
 * Javaが書き込む /files は IndexedDB に置かれ、同じサイトのすべてのJVMで共有される。
 * コンテナの間で混ざらないように、このWorkerだけの名前に変える。終わったものは、次に起動したときに消す。
 */
async function isolateStorage() {
  const own = `${PREFIX}${crypto.randomUUID()}:`;
  await new Promise((resolve) => { navigator.locks.request(own, () => { resolve(); return new Promise(() => {}); }); });
  const { open, deleteDatabase } = IDBFactory.prototype;
  IDBFactory.prototype.open = function openOwn(name, ...rest) { return open.call(this, own + name, ...rest); };
  const { held } = await navigator.locks.query();
  const alive = new Set(held.map(({ name }) => name));
  for (const { name } of await indexedDB.databases()) {
    if (name.startsWith(PREFIX) && !alive.has(name.slice(0, own.length))) deleteDatabase.call(indexedDB, name);
  }
}

function loadCheerpJ(version) {
  try {
    importScripts(`https://cjrtnc.leaningtech.com/${version}/loader.js`);
  } catch (error) {
    throw new Error(`Javaの実行環境を読み込めません（${error.message}）。cjrtnc.leaningtech.com への接続が要ります`);
  }
}

export class Jvm {
  #directory; // コンテナの作業フォルダー
  #remote;
  #print;
  #onListening;
  #env;
  #commands = [];
  #wake;
  #onDone;
  #servers = new Map(); // ポート → { requests, wake, isStopped }
  #waiting = new Map(); // リクエストの番号 → { body, resolve, reject }
  #fetched = new Map();
  #lastId = 0;
  #stale = new Set();
  #writing = new Map(); // 書き戻している最中のパス → その数
  exit; // JVMが終わったら、終了コードで解決する

  /**
   * @param workdir コンテナの作業フォルダー。この中だけがJavaから見える
   * @param remote コンテナのファイル (method, ...args) => Promise
   * @param print 出力。行の途中で切れていることもある (text, isError) => void
   * @param onListening ポートで待ち受けを始めたとき (port) => void
   */
  constructor({ workdir, remote, print, env = {}, onListening = () => {} }) {
    this.#directory = workdir;
    this.#remote = remote;
    this.#print = print;
    this.#env = env;
    this.#onListening = onListening;
  }

  #path(relative) { return this.#directory === '/' ? `/${relative}` : `${this.#directory}/${relative}`; }
  #relative(path) { return this.#directory === '/' ? path.slice(1) : path.slice(this.#directory.length + 1); }

  async start({ java, cheerpj }) {
    await isolateStorage();
    loadCheerpJ(cheerpj);
    await cheerpjInit({
      version: Number(java),
      status: 'none',
      natives: this.#natives(),
      javaProperties: [
        'com.sun.net.httpserver.HttpServerProvider=bridge.Provider', `user.dir=${MIRROR}`,
        'user.language=ja', 'user.country=JP',
      ],
    });
    const jar = await fetch(new URL('./bridge.jar', import.meta.url));
    cheerpOSAddStringFile('/str/bridge.jar', new Uint8Array(await jar.arrayBuffer()));
    this.exit = cheerpjRunMain('bridge.Launcher', '/str/bridge.jar');
  }

  /** プログラムが終わった後に、書いたファイルをコンテナに戻す。 */
  save() { return cheerpjRunMain('bridge.Launcher', '/str/bridge.jar', 'save'); }

  /** @returns {Promise<boolean>} 終わったときに、成功したかどうか。serve では main が返ったとき */
  command(...words) {
    for (const server of this.#servers.values()) {
      server.isStopped = true;
      server.wake?.();
    }
    this.#servers.clear();
    return new Promise((resolve) => {
      this.#onDone = resolve;
      this.#commands.push(words);
      this.#wake?.();
    });
  }

  get ports() { return [...this.#servers.keys()]; }

  /** @returns {Promise<{ status, headers, body }>} */
  request(port, { method, path, headers, body }) {
    const id = this.#lastId++;
    const server = this.#servers.get(port);
    return new Promise((resolve) => {
      this.#waiting.set(id, { body, resolve });
      server.requests.push([id, method, path, formatHeaders(headers)].join('\n'));
      server.wake?.();
    });
  }

  markChanged(path) {
    const isInside = this.#directory === '/' || path.startsWith(`${this.#directory}/`);
    const isOwn = [...this.#writing.keys()].some((own) => path === own || path.startsWith(`${own}/`));
    if (isInside && !isOwn) this.#stale.add(path);
  }

  /** コンテナに書き戻す。その間に届く変更の知らせは、自分が書いたものなので無視する。 */
  async #save(relative, method, ...args) {
    const path = this.#path(relative);
    this.#writing.set(path, (this.#writing.get(path) ?? 0) + 1);
    try {
      if (method !== 'rm' || await this.#remote('exists', path)) await this.#remote(method, path, ...args);
    } catch (error) {
      this.#print(`ファイルを保存できません: ${path}（${error.message}）`);
    } finally {
      const count = this.#writing.get(path) - 1;
      if (count) this.#writing.set(path, count);
      else this.#writing.delete(path);
    }
  }

  async #tree() {
    const entries = await this.#remote('readTree', this.#directory, { isListOnly: true });
    return entries.map(({ path, type }) => (type === 'dir' ? 'd' : 'f') + this.#relative(path));
  }

  async #changes() {
    const paths = [...this.#stale].sort();
    this.#stale.clear();
    const found = new Map();
    for (const path of paths) {
      if (!await this.#remote('exists', path)) {
        found.set(path, '-');
        continue;
      }
      for (let p = parentOf(path); p.length > this.#directory.length; p = parentOf(p)) found.set(p, 'd');
      found.set(path, (await this.#remote('stat', path)).type === 'dir' ? 'd' : 'f');
    }
    return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, type]) => type + this.#relative(path));
  }

  async #fetch(url, method, headers, body) {
    const hasBody = method !== 'GET' && method !== 'HEAD';
    try {
      const response = await fetch(url, { method, headers: parseHeaders(headers), body: hasBody ? new Uint8Array(body) : undefined });
      return { status: response.status, headers: formatHeaders(response.headers), body: new Int8Array(await response.arrayBuffer()) };
    } catch {
      return { status: 0, headers: '', body: new Int8Array(0) };
    }
  }

  /** bridge/Native.java の中身。 */
  #natives() {
    const functions = {
      command: async () => {
        while (!this.#commands.length) await new Promise((resolve) => { this.#wake = resolve; });
        return this.#commands.shift();
      },
      done: async (isOk) => { this.#onDone(Boolean(isOk)); },
      environment: async () => Object.entries(this.#env).flat(),
      print: async (text, isError) => { this.#print(text.replaceAll(`${MIRROR}/`, this.#path('')), Boolean(isError)); },

      listening: async (port) => {
        this.#servers.set(port, { requests: [] });
        this.#onListening(port);
      },
      next: async (port) => {
        const server = this.#servers.get(port);
        while (server && !server.isStopped && !server.requests.length) {
          await new Promise((resolve) => { server.wake = resolve; });
        }
        return server && !server.isStopped ? server.requests.shift() : null;
      },
      body: async (id) => new Int8Array(this.#waiting.get(id).body),
      reply: async (id, status, headers, body) => {
        this.#waiting.get(id)?.resolve({ status, headers: parseHeaders(headers), body: new Uint8Array(body) });
        this.#waiting.delete(id);
      },

      fetch: async (...args) => {
        const id = this.#lastId++;
        this.#fetched.set(id, await this.#fetch(...args));
        return id;
      },
      fetchedStatus: async (id) => this.#fetched.get(id).status,
      fetchedHeaders: async (id) => this.#fetched.get(id).headers,
      fetchedBody: async (id) => {
        const { body } = this.#fetched.get(id);
        this.#fetched.delete(id);
        return body;
      },

      tree: () => this.#tree(),
      changes: () => this.#changes(),
      read: async (path) => new Int8Array(await this.#remote('readFile', this.#path(path))),
      write: (path, body) => this.#save(path, 'writeFile', new Uint8Array(body)),
      mkdir: (path) => this.#save(path, 'mkdir', { recursive: true }),
      remove: (path) => this.#save(path, 'rm', { recursive: true }),
    };
    return Object.fromEntries(Object.entries(functions).map(([name, call]) => [
      `Java_bridge_Native_${name}`, async (lib, ...args) => call(...args)]));
  }
}
