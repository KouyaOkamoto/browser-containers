import { ContainerError } from './errors.js';

/** 絶対パスに正規化する。`..` はルートより上には出ない。 */
export function normalizePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new ContainerError('EINVAL', `絶対パスを指定してください: ${path}`);
  }
  const parts = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return '/' + parts.join('/');
}

export function parentOf(path) {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

/** 親から順に、ルートを除く祖先を返す。/a/b/c → /a/b, /a */
function* ancestorsOf(path) {
  for (let p = parentOf(path); p !== '/'; p = parentOf(p)) yield p;
}

function deleteDescendants(table, path) {
  for (const key of table.keys()) if (key.startsWith(path + '/')) table.delete(key);
}

/**
 * 読み取り専用レイヤーの表を、下から順に1つへ統合する。
 * 起動時に1度だけ行い、読み取りのたびに全レイヤーを探さずに済ませる。
 */
export function mergeLayers(layers) {
  const merged = new Map();
  for (const layer of layers) {
    // 祖先が子孫より先に来る順で適用する（/a を消してから /a/b を置く）
    const entries = [...layer.entries].sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const entry of entries) {
      if (entry.type !== 'dir' || entry.opaque) deleteDescendants(merged, entry.path);
      if (entry.type === 'whiteout') merged.delete(entry.path);
      else merged.set(entry.path, { ...entry, layer: layer.id });
    }
  }
  return merged;
}

const toBytes = (data) => {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data.slice();
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  throw new ContainerError('EINVAL', '書き込めるのは文字列、Uint8Array、ArrayBufferだけです');
};

/**
 * 共有の読み取り専用レイヤーに、コンテナ専用の書き込み層を1枚重ねたファイルシステム。
 *
 * 書き込み層の表はメモリにも持つため、1つのコンテナに対して同時に1インスタンスだけ使うこと
 * （二重起動の防止はWeb Locks側の役目）。操作は直列に実行し、保存が済んでからメモリに反映する。
 */
export class OverlayFS {
  #store;
  #containerId;
  #lower;
  #upper;
  #emit;
  #queue = Promise.resolve();

  static async open({ store, containerId, layerIds, emit = () => {} }) {
    const fs = new OverlayFS();
    fs.#store = store;
    fs.#containerId = containerId;
    fs.#emit = emit;
    const layers = await Promise.all(layerIds.map((id) => store.getLayer(id)));
    const missing = layerIds.filter((_, i) => !layers[i]);
    if (missing.length) throw new ContainerError('ENOLAYER', `レイヤーがありません: ${missing}`);
    fs.#lower = mergeLayers(layers);
    fs.#upper = new Map((await store.listUpper(containerId)).map((e) => [e.path, e]));
    return fs;
  }

  #serialize(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  /** 進行中の操作がすべて終わるのを待つ。 */
  flush() {
    return this.#serialize(() => {});
  }

  /** 書き込み層に隠されていない、下層のエントリーを返す。 */
  #visibleLower(path) {
    for (const ancestor of ancestorsOf(path)) {
      const entry = this.#upper.get(ancestor);
      if (entry && (entry.type !== 'dir' || entry.opaque)) return undefined;
    }
    return this.#lower.get(path);
  }

  #lookup(path) {
    if (path === '/') return { path, type: 'dir', source: 'root' };
    const upper = this.#upper.get(path);
    if (upper) return upper.type === 'whiteout' ? undefined : { ...upper, source: 'upper' };
    const lower = this.#visibleLower(path);
    return lower && { ...lower, source: 'lower' };
  }

  #require(path) {
    const entry = this.#lookup(path);
    if (!entry) throw new ContainerError('ENOENT', `見つかりません: ${path}`);
    return entry;
  }

  #requireParentDir(path) {
    if (this.#require(parentOf(path)).type !== 'dir') {
      throw new ContainerError('ENOTDIR', `親がディレクトリではありません: ${path}`);
    }
  }

  async #readBody(entry) {
    const body = entry.source === 'upper'
      ? await this.#store.getUpperBody(this.#containerId, entry.path)
      : await this.#store.getBlob(entry.hash);
    if (!body) throw new ContainerError('EIO', `本体が失われています: ${entry.path}`);
    return body;
  }

  /** 先に永続化し、成功したらメモリに反映する。 */
  async #apply(changes) {
    await this.#store.updateUpper(this.#containerId, changes);
    for (const { path, entry } of changes) {
      if (entry) this.#upper.set(path, entry);
      else this.#upper.delete(path);
    }
  }

  #children(path) {
    const prefix = path === '/' ? '/' : path + '/';
    const names = new Set();
    for (const table of [this.#lower, this.#upper]) {
      for (const key of table.keys()) {
        if (!key.startsWith(prefix)) continue;
        const name = key.slice(prefix.length);
        if (!name.includes('/') && this.#lookup(key)) names.add(name);
      }
    }
    return [...names].sort();
  }

  readFile(path, encoding) {
    return this.#serialize(async () => {
      const entry = this.#require(normalizePath(path));
      if (entry.type === 'dir') throw new ContainerError('EISDIR', `ディレクトリです: ${path}`);
      const body = await this.#readBody(entry);
      return encoding ? new TextDecoder(encoding).decode(body) : body;
    });
  }

  writeFile(path, data) {
    return this.#serialize(() => this.#write(normalizePath(path), toBytes(data)));
  }

  appendFile(path, data) {
    return this.#serialize(async () => {
      const target = normalizePath(path);
      const added = toBytes(data);
      const entry = this.#lookup(target);
      if (entry?.type !== 'file') return this.#write(target, added);
      const current = await this.#readBody(entry);
      const body = new Uint8Array(current.length + added.length);
      body.set(current);
      body.set(added, current.length);
      return this.#write(target, body);
    });
  }

  async #write(path, body) {
    const existing = this.#lookup(path);
    if (existing?.type === 'dir') throw new ContainerError('EISDIR', `ディレクトリです: ${path}`);
    this.#requireParentDir(path);
    const entry = { path, type: 'file', size: body.length, mtime: Date.now() };
    await this.#apply([{ path, entry, body }]);
    if (existing?.source === 'lower') this.#emit('fs.copy-up', { path, layer: existing.layer });
    this.#emit('fs.write', { path, size: body.length });
  }

  mkdir(path, { recursive = false } = {}) {
    return this.#serialize(async () => {
      const target = normalizePath(path);
      const missing = [];
      for (let p = target; ; p = parentOf(p)) {
        const entry = this.#lookup(p);
        if (entry) {
          if (entry.type !== 'dir') {
            throw new ContainerError(p === target ? 'EEXIST' : 'ENOTDIR', `ファイルがあります: ${p}`);
          }
          break;
        }
        missing.unshift(p);
      }
      if (!missing.length && !recursive) throw new ContainerError('EEXIST', `すでにあります: ${target}`);
      if (missing.length > 1 && !recursive) {
        throw new ContainerError('ENOENT', `親がありません: ${target}`);
      }
      if (!missing.length) return;
      await this.#apply(missing.map((p) => ({
        path: p,
        // 削除済みの印を置き換えるときは、消したはずの下層の中身が復活しないよう opaque にする
        entry: { path: p, type: 'dir', mtime: Date.now(), opaque: this.#upper.has(p) },
      })));
      for (const p of missing) this.#emit('fs.mkdir', { path: p });
    });
  }

  rm(path, { recursive = false } = {}) {
    return this.#serialize(async () => {
      const target = normalizePath(path);
      if (target === '/') throw new ContainerError('EPERM', 'ルートは削除できません');
      const entry = this.#require(target);
      if (entry.type === 'dir' && !recursive && this.#children(target).length) {
        throw new ContainerError('ENOTEMPTY', `空ではありません: ${target}`);
      }
      const changes = [...this.#upper.keys()]
        .filter((key) => key.startsWith(target + '/'))
        .map((key) => ({ path: key }));
      const hidesLower = this.#visibleLower(target) !== undefined;
      changes.push(hidesLower
        ? { path: target, entry: { path: target, type: 'whiteout', mtime: Date.now() } }
        : { path: target });
      await this.#apply(changes);
      this.#emit(hidesLower ? 'fs.whiteout' : 'fs.rm', { path: target });
    });
  }

  readdir(path) {
    return this.#serialize(() => {
      const target = normalizePath(path);
      if (this.#require(target).type !== 'dir') {
        throw new ContainerError('ENOTDIR', `ディレクトリではありません: ${target}`);
      }
      return this.#children(target);
    });
  }

  /** ディレクトリの中のファイルを、下の階層まで含めて絶対パスで返す。 */
  listFiles(path) {
    return this.#serialize(() => {
      const target = normalizePath(path);
      if (this.#require(target).type !== 'dir') {
        throw new ContainerError('ENOTDIR', `ディレクトリではありません: ${target}`);
      }
      const prefix = target === '/' ? '/' : `${target}/`;
      return [...new Set([...this.#lower.keys(), ...this.#upper.keys()])]
        .filter((key) => key.startsWith(prefix) && this.#lookup(key)?.type === 'file').sort();
    });
  }

  stat(path) {
    return this.#serialize(() => {
      const { type, size = 0, mtime } = this.#require(normalizePath(path));
      return { type, size, mtime };
    });
  }

  exists(path) {
    return this.#serialize(() => this.#lookup(normalizePath(path)) !== undefined);
  }

  /** 表示用。各パスがどの層から来ているかを返す。書き込み層が隠したものも含む。 */
  inspect() {
    return this.#serialize(() => {
      const paths = new Set([...this.#lower.keys(), ...this.#upper.keys()]);
      return [...paths].sort().flatMap((path) => {
        const entry = this.#lookup(path);
        if (entry) {
          const { type, size = 0, source, layer = null } = entry;
          return [{ path, type, size, source, layer }];
        }
        return this.#upper.get(path)?.type === 'whiteout'
          ? [{ path, type: 'whiteout', size: 0, source: 'upper', layer: null }]
          : [];
      });
    });
  }
}
