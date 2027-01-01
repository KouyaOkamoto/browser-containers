import { loadModule } from '../build/load-module.js';
import { ContainerError } from '../core/errors.js';
import { callFs } from '../core/fs-protocol.js';
import { isPython } from '../python/runtime.js';
import { appUrl } from './service-worker-client.js';

/** ポート1つを受け持つWorker。暴走しても kill() で止められる。 */
export class ServerProcess {
  /** 'starting' | 'listening' | 'failed' | 'killed' */
  state = 'starting';
  #worker;
  #port;
  #container;
  #fs;
  #log;
  #onListening;
  #nextId = 0;
  #pending = new Map();
  #ready;
  #settleReady;

  constructor({ container, port, entry, fs, log, onListening }) {
    this.entry = entry;
    this.#port = port;
    this.#container = container;
    this.#fs = fs;
    this.#log = log;
    this.#onListening = onListening;
    // 起動の成否を問わず「決着」で解決する。成否は state で見る
    this.#ready = new Promise((resolve) => { this.#settleReady = resolve; });
    // Service Workerが送信元のコンテナを見分けられるよう、URLに名前を付ける
    const workerUrl = new URL('./server-worker.js', import.meta.url);
    workerUrl.search = new URLSearchParams({ container: container.name, port });
    this.#worker = new Worker(workerUrl, {
      type: 'module', name: `${container.name}:${port}`,
    });
    this.#worker.onmessage = ({ data }) => this.#onMessage(data);
    this.#worker.onerror = (event) => {
      event.preventDefault();
      this.#log('server.error', { port, message: event.message ?? 'Workerを起動できません' });
      if (this.state === 'starting') this.#setState('failed');
    };
    this.#worker.postMessage({
      type: 'init', container: container.name, port, env: container.env ?? {},
      workdir: container.workdir, entry, source: appUrl(`@@fs/${container.id}${entry}`),
    });
  }

  #setState(state) {
    this.state = state;
    this.#settleReady();
    this.#log(`server.${state}`, { port: this.#port, entry: this.entry });
  }

  async #onMessage(message) {
    if (message.type === 'listening') {
      this.#setState('listening');
      this.#onListening?.();
    } else if (message.type === 'failed') {
      this.#log('server.error', { port: this.#port, message: message.message });
      this.#setState('failed');
      this.#worker.terminate();
    } else if (message.type === 'log') {
      this.#log('server.log', { port: this.#port, message: message.message });
    } else if (message.type === 'response') {
      this.#pending.get(message.id)?.resolve(message.reply);
      this.#pending.delete(message.id);
    } else if (message.type === 'fs') {
      const result = message.method === 'loadPageModule'
        ? await loadModule(this.#fs, message.args[0], { forPage: true })
          .then((value) => ({ value }), ({ code = 'EIO', message: text }) => ({ error: { code, message: text } }))
        : await callFs(this.#fs, message.method, message.args);
      this.#worker.postMessage({ type: 'fs-result', id: message.id, ...result });
    }
  }

  /** コンテナのファイルが変わったことを伝える。ファイルをメモリに写して使う言語（Python）が必要とする。 */
  notifyFileChange(path) {
    if (isPython(this.entry) && ['starting', 'listening'].includes(this.state)) this.#worker.postMessage({ type: 'fs-change', path });
  }

  #assertListening() {
    if (this.state !== 'listening') {
      throw new ContainerError(
        'connection-refused',
        `${this.#container.name}:${this.#port} のサーバーは動いていません（${this.state}）`,
      );
    }
  }

  async handle({ method, path, headers, body }) {
    await this.#ready;
    this.#assertListening();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      const url = `http://${this.#container.name}:${this.#port}${path}`;
      this.#worker.postMessage(
        { type: 'request', id, url, init: { method, headers, body } },
        body ? [body] : [],
      );
    });
  }

  kill() {
    if (this.state === 'killed') return;
    this.#worker.terminate();
    this.#setState('killed');
    for (const { reject } of this.#pending.values()) {
      reject(new ContainerError('killed', 'サーバーが処理中に停止しました'));
    }
    this.#pending.clear();
  }
}
