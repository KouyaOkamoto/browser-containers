// WASIのプログラムに見せる、メモリの上のファイルシステム。
// WASIの関数は「その場で」答えを返す必要があるが、コンテナのファイルは「頼んで待つ」形でしか読めない。
// そこで、先にすべてを写し、変わった分を後から書き戻す。

const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
const isInside = (path, directory) => path === directory || path.startsWith(`${directory}/`);

/** コンテナには保存しない場所。 */
const IGNORED = ['/dev', '/proc', '/tmp'];
const isIgnored = (path) => IGNORED.some((directory) => isInside(path, directory));

let lastId = 1;

export class Directory {
  id = lastId++;
  children = new Map(); // 名前 → Directory か MemoryFile
  mtime = Date.now();
  isDir = true;
  size = 0;
}

export class MemoryFile {
  id = lastId++;
  isDir = false;
  mtime = Date.now();
  version = 0; // 書き換えるたびに増える
  size;
  #buffer;

  constructor(bytes = new Uint8Array()) {
    this.#buffer = bytes;
    this.size = bytes.length;
  }

  get bytes() { return this.#buffer.subarray(0, this.size); }

  #touch() {
    this.version++;
    this.mtime = Date.now();
  }

  resize(size) {
    if (size > this.#buffer.length) {
      // 少しずつ書き足されることが多いので、余裕を持って広げる
      const grown = new Uint8Array(Math.max(size, this.#buffer.length * 2, 256));
      grown.set(this.bytes);
      this.#buffer = grown;
    } else if (size < this.size) {
      // 写したときのものを壊さないように、縮めるときは作り直す
      this.#buffer = this.#buffer.slice(0, size);
    }
    this.size = size;
    this.#touch();
  }

  write(bytes, offset) {
    if (offset + bytes.length > this.size) this.resize(offset + bytes.length);
    this.#buffer.set(bytes, offset);
    this.#touch();
  }
}

export class MemoryFs {
  root = new Directory();
  #remote;
  #onError;
  #known = new Map(); // パス → { node, version }。コンテナと同じ内容だと分かっているもの
  #stale = new Set(); // コンテナの側で変わり、まだ写していないもの
  #saving = [];

  /**
   * @param remote コンテナのファイル (method, ...args) => Promise
   * @param onError 書き戻せなかったときに呼ばれる (path, error)
   */
  constructor({ remote, onError }) {
    this.#remote = remote;
    this.#onError = onError;
  }

  async load() {
    for (const { path, type, body } of await this.#remote('readTree', '/', { ignored: IGNORED })) {
      this.#put(path, type === 'dir' ? new Directory() : new MemoryFile(body));
    }
    this.#put('/tmp', new Directory());
    this.#known = this.#scan();
  }

  find(path) {
    let node = this.root;
    for (const name of path.split('/').filter(Boolean)) node = node?.children?.get(name);
    return node;
  }

  #put(path, node) {
    let directory = this.root;
    const names = path.split('/').filter(Boolean);
    const last = names.pop();
    for (const name of names) {
      if (!directory.children.get(name)?.isDir) directory.children.set(name, new Directory());
      directory = directory.children.get(name);
    }
    directory.children.set(last, node);
  }

  #scan() {
    const found = new Map();
    const walk = (directory, prefix) => {
      for (const [name, node] of directory.children) {
        const path = prefix + name;
        if (isIgnored(path)) continue;
        found.set(path, { node, version: node.version });
        if (node.isDir) walk(node, `${path}/`);
      }
    };
    walk(this.root, '/');
    return found;
  }

  /** プログラムが変えたものを、コンテナに書き戻す。 */
  async save() {
    const current = this.#scan();
    const removed = [...this.#known].filter(([path, { node }]) => current.get(path)?.node.isDir !== node.isDir).map(([path]) => path);
    const changed = [...current].filter(([path, { node, version }]) => {
      const before = this.#known.get(path);
      if (!before || before.node.isDir !== node.isDir) return true;
      return !node.isDir && (before.node !== node || before.version !== version);
    });
    this.#known = current;
    const attempt = async (path, action) => {
      try { await action(); } catch (error) { this.#onError(path, error); }
    };
    this.#saving = [...removed, ...changed.map(([path]) => path)];
    for (const path of removed.filter((p) => !removed.includes(parentOf(p)))) {
      await attempt(path, async () => {
        if (await this.#remote('exists', path)) await this.#remote('rm', path, { recursive: true });
      });
    }
    for (const [path, { node }] of changed) {
      await attempt(path, () => (node.isDir
        ? this.#remote('mkdir', path, { recursive: true }) : this.#remote('writeFile', path, node.bytes.slice())));
    }
    this.#saving = [];
  }

  /** コンテナの側でファイルが変わったことを知らせる。自分が書き戻したものは無視する。 */
  markChanged(path) {
    if (!isIgnored(path) && !this.#saving.some((own) => isInside(path, own))) this.#stale.add(path);
  }

  /** 知らせを受けたファイルを写す。プログラムが動いていないときに呼ぶこと。 */
  async refresh() {
    if (!this.#stale.size) return;
    for (const path of [...this.#stale].sort()) {
      this.#stale.delete(path);
      if (!await this.#remote('exists', path)) {
        this.find(parentOf(path))?.children?.delete(path.slice(path.lastIndexOf('/') + 1));
      } else if ((await this.#remote('stat', path)).type === 'dir') {
        if (!this.find(path)?.isDir) this.#put(path, new Directory());
      } else this.#put(path, new MemoryFile(await this.#remote('readFile', path)));
    }
    this.#known = this.#scan();
  }
}
