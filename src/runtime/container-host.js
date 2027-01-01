import { loadModule } from '../build/load-module.js';
import { ContainerError } from '../core/errors.js';
import { emit } from '../core/events.js';
import { callFs } from '../core/fs-protocol.js';
import { languageOf } from '../core/language.js';
import { acquire, acquireRun, aliveLock } from '../core/locks.js';
import { MountedFS } from '../core/mounted-fs.js';
import { announceListening } from '../core/reload.js';
import { readRuntime as readJava } from '../java/runtime.js';
import { pullRuntime, readRuntime as readPython } from '../python/runtime.js';
import { ServerProcess } from './server-process.js';

const errorInfo = (error) => ({ code: error.code ?? 'EIO', message: error.message });

/**
 * 1つのタブの中でコンテナを動かす。画面には依存せず、複数のコンテナを持てる。
 */
export class ContainerHost {
  #store;
  #clientId;
  #running = new Map();
  #control = new BroadcastChannel('bc:control');

  /** @param clientId Service Workerから見た、このタブのID */
  constructor(store, clientId) {
    this.#store = store;
    this.#clientId = clientId;
    navigator.serviceWorker.addEventListener('message', (event) => this.#onRequest(event));
    navigator.serviceWorker.startMessages();
    this.#control.onmessage = ({ data }) => this.#onControl(data);
  }

  /** Engineからの依頼。どのタブから来たかは問わない。 */
  async #onControl({ type, id, requestId, method, args }) {
    const container = this.#running.get(id);
    if (!container) return;
    if (type === 'stop') container.stop();
    else if (type === 'fs') {
      const result = await callFs(container.fs, method, args);
      this.#control.postMessage({ type: 'reply', requestId, ...result });
    } else if (type === 'restart') {
      container.startServers({ restarted: true });
      this.#control.postMessage({ type: 'reply', requestId });
    }
  }

  /** @param onStop 停止の後始末が終わったときに呼ばれる */
  async start(id, { onStop } = {}) {
    const releaseRun = await acquireRun(id);
    if (!releaseRun) throw new ContainerError('ERUNNING', 'このコンテナは別のタブで実行中です');
    let releaseAlive;
    let container;
    try {
      const info = await this.#store.getContainer(id);
      if (!info) throw new ContainerError('ENOCONTAINER', `コンテナがありません: ${id}`);
      const log = (type, detail) => emit(type, { container: info.name, ...detail });
      const fs = await MountedFS.open({
        store: this.#store, containerId: id, layerIds: info.layers, mounts: info.mounts,
        emit: (type, detail) => {
          log(type, detail);
          if (type !== 'fs.copy-up') container?.notifyFileChange(detail.path);
        },
      });
      const languages = new Set(Object.values(info.servers).map((entry) => languageOf(entry).name));
      if (languages.has('python')) await this.#preparePython(fs);
      if (languages.has('java')) await this.#prepareJava(fs);
      container = new RunningContainer(info, fs, log, async () => {
        this.#running.delete(id);
        // 停止を待つ側がすぐ削除や再起動をできるよう、実行権を先に返す
        await releaseRun();
        await releaseAlive();
        onStop?.();
      });
      this.#running.set(id, container);
      releaseAlive = await acquire(aliveLock(id, this.#clientId));
      log('container.start', { image: info.image });
      container.startServers();
      return container;
    } catch (error) {
      this.#running.delete(id);
      await releaseRun();
      await releaseAlive?.();
      throw error;
    }
  }

  async #preparePython(fs) {
    const runtime = await readPython(fs);
    if (!runtime) throw new ContainerError('ENOPYTHON', 'Pythonのサーバーは、python のイメージから作ってください（Dockerfile なら FROM python）');
    await pullRuntime(runtime.pyodide, { onPull: () => emit('runtime.pull', { name: `Python ${runtime.python}`, size: '約6MB' }) });
  }

  async #prepareJava(fs) {
    const runtime = await readJava(fs);
    if (!runtime) throw new ContainerError('ENOJAVA', 'Javaのサーバーは、java のイメージから作ってください（Dockerfile なら FROM java）');
    emit('runtime.start', { name: `Java ${runtime.java}` });
  }

  async #onRequest({ data, ports: [port] }) {
    if (!port) return;
    const container = this.#running.get(data.id);
    try {
      if (!container) throw new ContainerError('not-running', 'コンテナは停止しています');
      if (data.type === 'source') {
        port.postMessage({ body: await container.readSource(data.path) });
      } else if (data.type === 'request') {
        if (container.isStarting(data.port)) port.postMessage({ isStarting: true });
        const reply = await container.handle(data.port, data.request);
        port.postMessage(reply, reply.body ? [reply.body] : []);
      }
    } catch (error) {
      port.postMessage({ error: errorInfo(error) });
    }
  }
}

class RunningContainer {
  #log;
  #cleanup;
  #stopping;
  #servers = new Map(); // ポート番号 → ServerProcess

  constructor(info, fs, log, cleanup) {
    this.info = info;
    this.fs = fs;
    this.#log = log;
    this.#cleanup = cleanup;
  }

  /** @param restarted 起動し直しなら true。開いている画面が再読み込みされる */
  startServers(options) {
    for (const port of Object.keys(this.info.servers)) this.startServer(Number(port), options);
  }

  startServer(port, { restarted = false } = {}) {
    const entry = this.info.servers[port];
    if (!entry) throw new ContainerError('EINVAL', `ポート${port}のサーバーは定義されていません`);
    const onListening = () => announceListening({ container: this.info.name, port, restarted });
    if (restarted && this.#servers.get(port)?.reload(onListening)) return;
    this.#servers.get(port)?.kill();
    this.#servers.set(port, new ServerProcess({
      container: this.info, port, entry, fs: this.fs, log: this.#log,
      onListening,
    }));
  }

  notifyFileChange(path) { for (const server of this.#servers.values()) server.notifyFileChange(path); }

  killServer(port) { this.#servers.get(port)?.kill(); }

  /** [{ port, entry, state }] */
  servers() {
    return [...this.#servers].map(([port, { entry, state }]) => ({ port, entry, state }));
  }

  /** サーバーのWorkerが import するソース。 */
  async readSource(path) {
    if (path.endsWith('.json')) return this.fs.readFile(path);
    try {
      return await loadModule(this.fs, path);
    } catch (error) {
      // ブラウザは「読み込めない」としか言わないので、変換の失敗はここで知らせる
      if (error.code === 'ESYNTAX') this.#log('server.error', { message: error.message });
      throw error;
    }
  }

  isStarting(port) { return this.#servers.get(port)?.state === 'starting'; }

  async handle(port, request) {
    const server = this.#servers.get(port);
    if (!server) {
      throw new ContainerError('connection-refused', `${this.info.name} のポート${port}は開いていません`);
    }
    try {
      return await server.handle(request);
    } catch (error) {
      // 保存が続いて起動し直した場合は、新しいサーバーに渡し直す。GETなら繰り返しても害はない
      const isReplaced = error.code === 'reloaded' || (error.code === 'killed' && this.#servers.get(port) !== server);
      if (isReplaced && ['GET', 'HEAD'].includes(request.method)) return this.handle(port, request);
      throw error;
    }
  }

  stop() {
    return (this.#stopping ??= (async () => {
      for (const server of this.#servers.values()) server.kill();
      await this.fs.flush();
      this.#log('container.stop');
      await this.#cleanup();
    })());
  }
}
