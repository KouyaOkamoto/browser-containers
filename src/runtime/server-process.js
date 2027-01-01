import { loadModule } from '../build/load-module.js';
import { ContainerError } from '../core/errors.js';
import { callFs } from '../core/fs-protocol.js';
import { languageOf } from '../core/language.js';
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
  #canReload = false;

  constructor({ container, port, entry, fs, log, onListening }) {
    this.entry = entry;
    this.#port = port;
    this.#container = container;
    this.#fs = fs;
    this.#log = log;
    this.#onListening = onListening;
    this.#awaitReady();
    const isJava = languageOf(entry).name === 'java';
    // Service Workerが送信元のコンテナを見分けられるよう、URLに名前を付ける
    const workerUrl = new URL(isJava ? '../java/server-worker.js' : './server-worker.js', import.meta.url);
    workerUrl.search = new URLSearchParams({ container: container.name, port });
    this.#worker = new Worker(workerUrl, {
      type: isJava ? 'classic' : 'module', name: `${container.name}:${port}`,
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

  /** 起動の成否を問わず「決着」で解決する。成否は state で見る */
  #awaitReady() { this.#ready = new Promise((resolve) => { this.#settleReady = resolve; }); }

  #setState(state) {
    this.state = state;
    this.#settleReady();
    this.#log(`server.${state}`, { port: this.#port, entry: this.entry });
  }

  async #onMessage(message) {
    if (this.state === 'killed') return;
    if (message.type === 'listening') {
      this.#canReload = languageOf(this.entry).name === 'java';
      this.#setState('listening');
      this.#onListening?.();
    } else if (message.type === 'failed') {
      this.#log('server.error', { port: this.#port, message: message.message });
      this.#setState('failed');
      if (message.isReloadable) this.#canReload = true;
      else this.#worker.terminate();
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

  /** コンテナのファイルが変わったことを伝える。ファイルをメモリに写して使う言語（JavaScript以外）が必要とする。 */
  notifyFileChange(path) {
    if (this.state !== 'killed' && languageOf(this.entry).name !== 'javascript') this.#worker.postMessage({ type: 'fs-change', path });
  }

  /**
   * 実行環境を起動したまま、プログラムだけを最初から動かし直す。起動に時間のかかる言語（Java）で使う。
   * @returns できなければ false。Workerごと作り直すこと
   */
  reload(onListening) {
    if (!this.#canReload) return false;
    this.#canReload = false;
    this.state = 'starting';
    this.#onListening = onListening;
    this.#awaitReady();
    this.#rejectPending('reloaded', 'サーバーが処理中に起動し直しました');
    this.#worker.postMessage({ type: 'reload' });
    return true;
  }

  #rejectPending(code, message) {
    for (const { reject } of this.#pending.values()) reject(new ContainerError(code, message));
    this.#pending.clear();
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
    this.#rejectPending('killed', 'サーバーが処理中に停止しました');
  }
}
