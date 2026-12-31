import { ContainerError } from './errors.js';
import { withLock } from './locks.js';
import { OverlayFS, normalizePath } from './overlay-fs.js';

/** ボリュームの中身は、コンテナの書き込み層と同じ場所に、このIDで保存する。 */
export const volumeId = (name) => `volume:${name}`;

const WRITES = new Set(['writeFile', 'appendFile', 'mkdir', 'rm']);
const isInside = (path, directory) => path === directory || path.startsWith(`${directory}/`);

/**
 * 名前付きボリューム1つ。
 * 別のタブのコンテナも同じボリュームに書くので、メモリに表を持ち続けず、
 * 操作のたびにロックを取って読み直す。
 */
class Volume {
  #store;
  #id;
  #lock;
  #emit;

  constructor({ store, name, lock, emit }) {
    this.#store = store;
    this.#id = volumeId(name);
    this.#lock = lock;
    this.#emit = emit;
  }

  #locked(mode, task) { return this.#lock(`bc:${this.#id}`, mode, task); }

  call(method, args) {
    return this.#locked(WRITES.has(method) ? 'exclusive' : 'shared', async () => {
      const fs = await OverlayFS.open({ store: this.#store, containerId: this.#id, layerIds: [], emit: this.#emit });
      return fs[method](...args);
    });
  }

  /** 空なら、置く場所にもともとあったファイルを写す（Dockerと同じ）。 */
  fillFrom(fs, path) {
    return this.#locked('exclusive', async () => {
      if ((await this.#store.listUpper(this.#id)).length) return;
      const changes = [];
      for (const { path: source, type } of await fs.inspect()) {
        if (type === 'whiteout' || !source.startsWith(`${path}/`)) continue;
        const target = source.slice(path.length);
        const { size, mtime } = await fs.stat(source);
        changes.push(type === 'dir'
          ? { path: target, entry: { path: target, type, mtime } }
          : { path: target, entry: { path: target, type, size, mtime }, body: await fs.readFile(source) });
      }
      if (changes.length) await this.#store.updateUpper(this.#id, changes);
    });
  }

  flush() { return this.#locked('exclusive', () => {}); }
}

/** コンテナのファイルシステムに、ボリュームを重ねたもの。使い方は OverlayFS と同じ。 */
export class MountedFS {
  #root;
  #mounts = []; // { path, name, readonly, volume }。親が先

  /** @param mounts parseMounts の結果 */
  static async open({ store, containerId, layerIds, mounts = [], emit = () => {}, lock = withLock }) {
    const root = await OverlayFS.open({ store, containerId, layerIds, emit });
    if (!mounts.length) return root;
    const fs = new MountedFS();
    fs.#root = root;
    for (const { volume: name, path, readonly } of mounts) {
      // 置く場所がなければ作る。一覧に出すためにも要る
      await fs.mkdir(path, { recursive: true });
      const volume = new Volume({
        store,
        name,
        lock,
        emit: (type, detail) => emit(type, { ...detail, path: path + detail.path, volume: name }),
      });
      await volume.fillFrom(fs, path);
      fs.#mounts.push({ path, name, readonly, volume });
    }
    return fs;
  }

  async #call(method, path, ...args) {
    const target = normalizePath(path);
    const mount = this.#mounts.findLast((m) => isInside(target, m.path));
    if (!mount) return this.#root[method](target, ...args);
    if (mount.readonly && WRITES.has(method)) {
      throw new ContainerError('EROFS', `読み取り専用のボリュームです: ${target}`);
    }
    try {
      return await mount.volume.call(method, [target.slice(mount.path.length) || '/', ...args]);
    } catch (error) {
      if (!(error instanceof ContainerError)) throw error;
      // ボリュームの中でのパスを、コンテナから見たパスに直す
      const message = error.message.replace(/: \/(.*)$/s, (_, rest) => `: ${mount.path}${rest && `/${rest}`}`);
      throw new ContainerError(error.code, message);
    }
  }

  readFile(path, encoding) { return this.#call('readFile', path, encoding); }
  writeFile(path, data) { return this.#call('writeFile', path, data); }
  appendFile(path, data) { return this.#call('appendFile', path, data); }
  mkdir(path, options) { return this.#call('mkdir', path, options); }
  readdir(path) { return this.#call('readdir', path); }
  stat(path) { return this.#call('stat', path); }
  exists(path) { return this.#call('exists', path); }

  async rm(path, options) {
    const target = normalizePath(path);
    const mount = this.#mounts.find((m) => isInside(m.path, target));
    if (mount && target !== '/') throw new ContainerError('EBUSY', `ボリュームが置かれているので削除できません: ${mount.path}`);
    return this.#call('rm', path, options);
  }

  async listFiles(path) {
    const target = normalizePath(path);
    if ((await this.stat(target)).type !== 'dir') {
      throw new ContainerError('ENOTDIR', `ディレクトリではありません: ${target}`);
    }
    const prefix = target === '/' ? '/' : `${target}/`;
    return (await this.inspect()).filter((e) => e.type === 'file' && e.path.startsWith(prefix)).map((e) => e.path);
  }

  /** 表示用。OverlayFS.inspect に、ボリュームの中身を加えたもの。 */
  async inspect() {
    const lists = await Promise.all([undefined, ...this.#mounts].map(async (mount) => {
      const entries = mount
        ? (await mount.volume.call('inspect', [])).map((entry) => (
          { ...entry, path: mount.path + entry.path, source: 'volume', volume: mount.name }))
        : await this.#root.inspect();
      // 別のボリュームに覆われて見えないものを除く
      return entries.filter(({ path }) => this.#mounts.findLast((m) => path.startsWith(`${m.path}/`)) === mount);
    }));
    return lists.flat().sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async flush() {
    await this.#root.flush();
    await Promise.all(this.#mounts.map(({ volume }) => volume.flush()));
  }
}
