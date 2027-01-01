import { assertVolumeName, normalizeRef, parseEnv, parseMounts } from './core/container-options.js';
import { ContainerError } from './core/errors.js';
import { emit } from './core/events.js';
import { unwrap } from './core/fs-protocol.js';
import { buildImage, commitContainer, saveImage } from './core/image.js';
import { acquireRun, listAlive, waitForExit, withLock } from './core/locks.js';
import { volumeId } from './core/mounted-fs.js';
import { OverlayFS, mergeLayers } from './core/overlay-fs.js';
import { readRuntime as readJava } from './java/runtime.js';
import { pullRuntime, readRuntime as readPython } from './python/runtime.js';

const NAME = /^[a-z0-9][a-z0-9_.-]*$/;
const REPLY_TIMEOUT = 5000;

/** dockerコマンドに当たる操作。画面には依存しない。 */
export class Engine {
  #store;
  #control = new BroadcastChannel('bc:control');

  constructor(store) { this.#store = store; }

  /** イメージの定義（images/index.js の形）から作る。 */
  build(definition) {
    return this.#changeImages(async () => {
      const image = await buildImage(this.#store, definition);
      emit('image.build', { image: image.ref, layers: image.layers });
      return image;
    });
  }

  /** 保存したばかりのレイヤーを、別のタブの rmi が「使われていない」と見なして消すのを防ぐ。 */
  #changeImages(task) { return withLock('bc:images', 'exclusive', task); }

  images() { return this.#store.listImages(); }

  /** @returns イメージ。なければ、使えるものを添えてエラーにする */
  async getImage(name) {
    const ref = normalizeRef(name);
    const image = await this.#store.getImage(ref);
    if (image) return image;
    throw new ContainerError('ENOIMAGE',
      `イメージがありません: ${ref}（Docker Hubのイメージは使えません。JavaScriptのサーバーなら base、Pythonなら python、Javaなら java、静的サイトなら static が使えます）`);
  }

  /** イメージの中身を読む。 */
  async openImage(name) {
    const { ref, layers } = await this.getImage(name);
    return OverlayFS.open({ store: this.#store, containerId: `image:${ref}`, layerIds: layers });
  }

  /**
   * イメージが使う言語の実行環境を、先に取得しておく。
   * @returns {{ name?: string, isPulled: boolean }} 実行環境が要らなければ name はない
   */
  async pull(name) {
    const fs = await this.openImage(name);
    const java = await readJava(fs);
    if (java) {
      const { warmUp } = await import('./java/cli.js');
      await warmUp(java);
      return { name: `Java ${java.java}`, isPulled: true };
    }
    const runtime = await readPython(fs);
    if (!runtime) return { isPulled: false };
    return { name: `Python ${runtime.python}`, isPulled: await pullRuntime(runtime.pyodide) };
  }

  async #assertWritable(ref) {
    if ((await this.#store.getImage(ref))?.builtin) {
      throw new ContainerError('EBUSY', `${ref} は付属のイメージなので、変えたり消したりできません。別の名前を使ってください`);
    }
  }

  /** @param options dockerfile/build.js の buildDockerfile を参照。{ files, noCache, onStep } */
  async buildDockerfile({ ref: name, ...options }) {
    const ref = normalizeRef(name);
    await this.#assertWritable(ref);
    const { buildDockerfile } = await import('./dockerfile/build.js');
    const { config, added } = await buildDockerfile({ store: this.#store, findImage: (from) => this.getImage(from), ...options });
    return this.#changeImages(async () => {
      for (const { layer, blobs } of added) await this.#store.putLayer(layer, blobs);
      const present = await Promise.all(config.layers.map((id) => this.#store.getLayer(id)));
      if (present.includes(undefined)) throw new ContainerError('ENOLAYER', '作っている間に、もとのイメージが消されました。もう一度 build してください');
      const image = await saveImage(this.#store, ref, config);
      emit('image.build', { image: ref, layers: image.layers });
      return image;
    });
  }

  tag(from, name) {
    return this.#changeImages(async () => {
      const ref = normalizeRef(name);
      const { builtin, ...image } = await this.getImage(from);
      await this.#assertWritable(ref);
      await this.#store.putImage({ ...image, ref });
    });
  }

  /** @returns {Promise<Uint8Array>} docker save と同じ構成のtar */
  saveImages(names) {
    return this.#changeImages(async () => {
      const images = new Map();
      for (const name of names) {
        const image = await this.getImage(name);
        images.set(image.ref, image);
      }
      const { packImages } = await import('./archive/image-archive.js');
      return packImages(this.#store, [...images.values()]);
    });
  }

  /** @returns storeImages の結果 */
  async loadImages(bytes) {
    const { storeImages, unpackImages } = await import('./archive/image-archive.js');
    const images = await unpackImages(bytes);
    return this.#changeImages(() => storeImages(this.#store, images));
  }

  /** @returns 使われなくなって消したレイヤーの数 */
  removeImage(name) {
    return this.#changeImages(async () => {
      const { ref } = await this.getImage(name);
      await this.#assertWritable(ref);
      const users = (await this.#store.listContainers()).filter((c) => c.image === ref).map((c) => c.name);
      if (users.length) throw new ContainerError('EBUSY', `使っているコンテナがあるので削除できません: ${users.join('、')}（先に rm してください）`);
      await this.#store.deleteImage(ref);
      return (await this.#store.collectGarbage()).length;
    });
  }

  /** 書き込み層がイメージから変えたもの: [{ path, kind: 'A'（追加） | 'C'（変更） | 'D'（削除） }] */
  async diff(id) {
    const { layers } = await this.#get(id);
    const lower = mergeLayers(await Promise.all(layers.map((layer) => this.#store.getLayer(layer))));
    const upper = await this.#store.listUpper(id);
    return upper.map(({ path, type }) => ({ path, kind: type === 'whiteout' ? 'D' : lower.has(path) ? 'C' : 'A' }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /**
   * 書き込み層を持つコンテナを作る。起動は、このIDを指定して別に行う。
   * @param workdir ターミナルで入ったときの、最初のディレクトリ
   * @param compose Composeで作るとき { project, service, hash }
   * @param env 環境変数 { 名前: 値 }
   * @param volumes ['ボリューム名:/パス'] か ['ボリューム名:/パス:ro']。なければ作る
   */
  async create({ name, image: ref, workdir, env = {}, volumes = [], compose }) {
    if (!NAME.test(name)) {
      throw new ContainerError('EINVAL', `名前に使えるのは英小文字、数字、_ . - です: ${name}`);
    }
    return this.#changeImages(async () => {
      const image = await this.getImage(ref);
      // イメージが後で作り直されても影響しないよう、レイヤーの並びを写しておく
      const container = {
        id: crypto.randomUUID().replaceAll('-', '').slice(0, 12),
        name,
        image: image.ref,
        layers: image.layers,
        servers: image.servers,
        workdir: workdir ?? image.workdir ?? '/',
        env: { ...image.env, ...parseEnv(Object.entries(env)) },
        mounts: parseMounts(volumes),
        ...(compose && { compose }),
        created: Date.now(),
      };
      await this.#store.addContainer(container);
      emit('container.create', { container: name, image: image.ref });
      return container;
    });
  }

  /** [{ name, created, project?, usedBy: [コンテナ名] }] */
  async volumes() {
    const [volumes, containers] = await Promise.all([this.#store.listVolumes(), this.#store.listContainers()]);
    return volumes.map((volume) => ({
      ...volume,
      usedBy: containers.filter((c) => c.mounts?.some((m) => m.volume === volume.name)).map((c) => c.name),
    }));
  }

  /** すでにあれば何もしない。 @param project Composeで作るときのプロジェクト名 */
  async createVolume(name, { project } = {}) {
    assertVolumeName(name);
    await this.#store.addVolume({ name, created: Date.now(), ...(project && { project }) });
  }

  async #getVolume(name) {
    const volume = (await this.volumes()).find((v) => v.name === name);
    if (!volume) throw new ContainerError('ENOVOLUME', `ボリュームがありません: ${name}（volume ls で一覧を見られます）`);
    return volume;
  }

  /** 中のファイルも調べる。 */
  async inspectVolume(name) {
    const volume = await this.#getVolume(name);
    const entries = (await this.#store.listUpper(volumeId(name))).filter((e) => e.type === 'file');
    return { ...volume, files: entries.map(({ path, size }) => ({ path, size })) };
  }

  async removeVolume(name) {
    await this.#getVolume(name);
    const users = await this.#store.deleteVolume(name, volumeId(name));
    if (users.length) throw new ContainerError('EBUSY', `使っているコンテナがあるので削除できません: ${users.join('、')}（先に rm してください）`);
  }

  async ps() {
    const [containers, alive] = await Promise.all([this.#store.listContainers(), listAlive()]);
    return containers
      .sort((a, b) => a.created - b.created)
      .map((c) => ({ ...c, running: alive.has(c.id), lockName: alive.get(c.id)?.lockName }));
  }

  async #get(id) {
    const container = await this.#store.getContainer(id);
    if (!container) throw new ContainerError('ENOCONTAINER', `コンテナがありません: ${id}`);
    return container;
  }

  async stop(id) {
    const { name } = await this.#get(id);
    const alive = (await listAlive()).get(id);
    if (!alive) return;
    this.#control.postMessage({ type: 'stop', id });
    try {
      await waitForExit(alive.lockName, AbortSignal.timeout(REPLY_TIMEOUT));
    } catch {
      throw new ContainerError('ETIMEDOUT', `${name} が応答しません。タブを直接閉じてください`);
    }
  }

  /** 実行中のコンテナのファイルを操作する。別のタブで動いていてもよい。 */
  async fs(id, method, ...args) {
    return unwrap(await this.#ask(id, { type: 'fs', method, args }));
  }

  /** コンテナは動かしたまま、中のサーバーだけを起動し直す。 */
  async restartServers(id) {
    await this.#ask(id, { type: 'restart' });
  }

  /** コンテナを動かしているタブに依頼し、返事を待つ。 */
  async #ask(id, message) {
    const { name } = await this.#get(id);
    if (!(await listAlive()).has(id)) {
      throw new ContainerError('ENOTRUNNING', `コンテナが実行中ではありません: ${name}（ブラウザのターミナルで start ${name}）`);
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        this.#control.removeEventListener('message', onMessage);
        settle(value);
      };
      const onMessage = ({ data }) => {
        if (data.type === 'reply' && data.requestId === requestId) finish(resolve, data);
      };
      const timer = setTimeout(() => finish(reject,
        new ContainerError('ETIMEDOUT', `${name} が応答しません`)), REPLY_TIMEOUT);
      this.#control.addEventListener('message', onMessage);
      this.#control.postMessage({ ...message, id, requestId });
    });
  }

  async rm(id) {
    const { name } = await this.#get(id);
    // 実行権を取ってから消すので、削除中に起動されることはない
    const release = await acquireRun(id);
    if (!release) throw new ContainerError('EBUSY', `実行中は削除できません: ${name}`);
    try {
      await this.#store.deleteContainer(id);
    } finally {
      await release();
    }
    emit('container.rm', { container: name });
  }

  async commit(id, name) {
    if (!name) throw new ContainerError('EINVAL', 'イメージ名を指定してください');
    const ref = normalizeRef(name);
    const container = await this.#get(id);
    return this.#changeImages(async () => {
      await this.#assertWritable(ref);
      const image = await commitContainer(this.#store, container, ref);
      emit('image.commit', { container: container.name, image: ref, layers: image.layers });
      return image;
    });
  }
}
