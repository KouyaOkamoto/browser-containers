// Emscriptenで変換した実行環境（Pyodideなど）と、コンテナのファイルシステムのつなぎ。
// 実行環境はファイルを「その場で」読むが、コンテナのファイルは「頼んで待つ」形でしか読めない。
// そこで、先にすべてを実行環境のメモリに写し、変わった分を後から書き戻す。

const isInside = (path, directories) => directories.some((d) => path === d || path.startsWith(`${d}/`));
const parentOf = (path) => path.slice(0, path.lastIndexOf('/')) || '/';

export class EmscriptenFiles {
  #FS;
  #remote;
  #ignored;
  #onError;
  #known = new Map(); // パス → { type, size, mtime, seen }。コンテナと同じ内容だと分かっているもの
  #stale = new Set(); // コンテナの側で変わり、まだ写していないもの
  #saving = [];
  #queue = Promise.resolve();

  /**
   * @param FS EmscriptenのFS
   * @param remote コンテナのファイル (method, ...args) => Promise
   * @param ignored 写さないディレクトリ
   * @param onError 書き戻せなかったときに呼ばれる (path, error)
   */
  constructor({ FS, remote, ignored, onError }) {
    this.#FS = FS;
    this.#remote = remote;
    this.#ignored = ignored;
    this.#onError = onError;
  }

  async load() {
    for (const { path, type, body } of await this.#remote('readTree', '/', { ignored: this.#ignored })) {
      if (type === 'dir') this.#FS.mkdirTree(path);
      else this.#write(path, body);
    }
    this.#known = this.#scan();
  }

  #write(path, body) {
    this.#FS.mkdirTree(parentOf(path));
    this.#FS.writeFile(path, body);
    // 直後に書き換えられても区別できるよう、写したものの更新日時は少し前にする
    const past = Date.now() - 1000;
    this.#FS.utime(path, past, past);
  }

  #stat(path) {
    const { mode, size, mtime } = this.#FS.lstat(path);
    const type = this.#FS.isDir(mode) ? 'dir' : this.#FS.isFile(mode) ? 'file' : 'other';
    return { type, size: type === 'dir' ? 0 : size, mtime: mtime.getTime(), seen: Date.now() };
  }

  #scan() {
    const found = new Map();
    const walk = (directory) => {
      for (const name of this.#FS.readdir(directory)) {
        if (name === '.' || name === '..') continue;
        const path = directory === '/' ? `/${name}` : `${directory}/${name}`;
        if (isInside(path, this.#ignored)) continue;
        const stat = this.#stat(path);
        if (stat.type === 'other') continue;
        found.set(path, stat);
        if (stat.type === 'dir') walk(path);
      }
    };
    walk('/');
    return found;
  }

  #isChanged(before, now) {
    if (before?.type !== now.type) return true;
    if (now.type === 'dir') return false;
    // 調べたのと同じミリ秒に書かれたものは、更新日時では区別できないので、変わったとみなす
    return before.size !== now.size || before.mtime !== now.mtime || now.mtime >= before.seen;
  }

  /** メモリの上で変わったものを、コンテナに書き戻す。 */
  save() {
    this.#queue = this.#queue.then(() => this.#save());
    return this.#queue;
  }

  async #save() {
    const current = this.#scan();
    const removed = [...this.#known.keys()].filter((path) => this.#known.get(path).type !== current.get(path)?.type);
    const changed = [...current].filter(([path, now]) => this.#isChanged(this.#known.get(path), now))
      .map(([path, { type }]) => ({ path, type, body: type === 'file' ? this.#FS.readFile(path) : undefined }));
    this.#known = current;
    if (!removed.length && !changed.length) return;

    const attempt = async (path, action) => {
      try { await action(); } catch (error) { this.#onError(path, error); }
    };
    this.#saving = [...removed, ...changed.map(({ path }) => path)];
    for (const path of removed.filter((p) => !removed.includes(parentOf(p)))) {
      await attempt(path, async () => {
        if (await this.#remote('exists', path)) await this.#remote('rm', path, { recursive: true });
      });
    }
    for (const { path, type, body } of changed) {
      await attempt(path, () => (type === 'dir'
        ? this.#remote('mkdir', path, { recursive: true }) : this.#remote('writeFile', path, body)));
    }
    this.#saving = [];
  }

  /** コンテナの側でファイルが変わったことを知らせる。自分が書き戻したものは無視する。 */
  markChanged(path) {
    if (!isInside(path, this.#saving) && !isInside(path, this.#ignored)) this.#stale.add(path);
  }

  /** 知らせを受けたファイルを、メモリに写す。 */
  async refresh() {
    await this.#queue;
    for (const path of [...this.#stale].sort()) {
      this.#stale.delete(path);
      const exists = await this.#remote('exists', path);
      const isDir = exists && (await this.#remote('stat', path)).type === 'dir';
      const body = exists && !isDir ? await this.#remote('readFile', path) : undefined;
      const here = this.#FS.analyzePath(path).exists ? this.#stat(path) : undefined;
      // 実行環境の側でも変わっていれば、そちらを残す
      if (here && this.#isChanged({ ...this.#known.get(path), seen: Infinity }, here)) continue;
      if (here && (!exists || isDir !== (here.type === 'dir'))) this.#remove(path, here.type);
      if (isDir) this.#FS.mkdirTree(path);
      else if (body) this.#write(path, body);
      if (exists) this.#remember(path);
    }
  }

  #remember(path) {
    for (let p = path; p !== '/'; p = parentOf(p)) this.#known.set(p, this.#stat(p));
  }

  #remove(path, type) {
    if (type === 'dir') {
      for (const name of this.#FS.readdir(path)) {
        if (name !== '.' && name !== '..') this.#remove(`${path}/${name}`, this.#stat(`${path}/${name}`).type);
      }
      this.#FS.rmdir(path);
    } else this.#FS.unlink(path);
    this.#known.delete(path);
  }
}
