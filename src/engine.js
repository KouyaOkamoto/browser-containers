import { assertVolumeName, parseEnv, parseMounts } from './core/container-options.js';
import { ContainerError } from './core/errors.js';
import { emit } from './core/events.js';
import { unwrap } from './core/fs-protocol.js';
import { buildImage, commitContainer } from './core/image.js';
import { acquireRun, listAlive, waitForExit } from './core/locks.js';
import { volumeId } from './core/mounted-fs.js';

const NAME = /^[a-z0-9][a-z0-9_.-]*$/;
const REPLY_TIMEOUT = 5000;

/** dockerコマンドに当たる操作。画面には依存しない。 */
export class Engine {
  #store;
  #control = new BroadcastChannel('bc:control');

  constructor(store) { this.#store = store; }

  async build(definition) {
    const image = await buildImage(this.#store, definition);
    emit('image.build', { image: image.ref, layers: image.layers });
    return image;
  }

  images() { return this.#store.listImages(); }

  /**
   * 書き込み層を持つコンテナを作る。起動は、このIDを指定して別に行う。
   * @param workdir ターミナルで入ったときの、最初のディレクトリ
   * @param compose Composeで作るとき { project, service, hash }
   * @param env 環境変数 { 名前: 値 }
   * @param volumes ['ボリューム名:/パス'] か ['ボリューム名:/パス:ro']。なければ作る
   */
  async create({ name, image: ref, workdir = '/', env = {}, volumes = [], compose }) {
    if (!NAME.test(name)) {
      throw new ContainerError('EINVAL', `名前に使えるのは英小文字、数字、_ . - です: ${name}`);
    }
    const image = await this.#store.getImage(ref);
    if (!image) throw new ContainerError('ENOIMAGE', `イメージがありません: ${ref}`);
    // イメージが後で作り直されても影響しないよう、レイヤーの並びを写しておく
    const container = {
      id: crypto.randomUUID().replaceAll('-', '').slice(0, 12),
      name,
      image: ref,
      layers: image.layers,
      servers: image.servers,
      workdir,
      env: parseEnv(Object.entries(env)),
      mounts: parseMounts(volumes),
      ...(compose && { compose }),
      created: Date.now(),
    };
    await this.#store.addContainer(container);
    emit('container.create', { container: name, image: ref });
    return container;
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

  async commit(id, ref) {
    if (!ref) throw new ContainerError('EINVAL', 'イメージ名を指定してください');
    const container = await this.#get(id);
    const image = await commitContainer(this.#store, container, ref);
    emit('image.commit', { container: container.name, image: ref, layers: image.layers });
    return image;
  }
}
