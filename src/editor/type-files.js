import { INDEX } from '../npm/packages.js';
import { collectTypes } from '../npm/types.js';

const CDN = 'https://cdn.jsdelivr.net/npm/';
const CACHE = 'bc-types';

/** jsDelivrから読む。一度読んだものは保存し、次からは通信しない。 */
async function fetchText(path) {
  const cache = await caches.open(CACHE);
  const url = CDN + path;
  let response = await cache.match(url);
  if (!response) {
    response = await fetch(url);
    // 「ない」ことも覚える。それ以外の失敗は一時的かもしれないので、覚えずに次回やり直す
    if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
    await cache.put(url, response.clone());
  }
  return response.ok ? response.text() : undefined;
}

/**
 * 入っているnpmパッケージの型定義を、node_modules の中にあるように見せる。
 * エディターからだけ見え、コンテナには入れない。
 */
export class TypeFiles {
  #fs;
  #files = new Map(); // 絶対パス → { text, bytes }
  #directories = new Map(); // 絶対パス → Map(名前 → 'file' | 'dir')
  #loading = Promise.resolve();
  #wasAsked = false; // node_modules の中を聞かれたことがあるか
  #isStale = false; // そう答えた後に、型がそろったか

  /** @param fs コンテナのファイルを読む関数 (メソッド名, ...引数) */
  constructor(fs) { this.#fs = fs; }

  /** 型定義を集め直す。 */
  load() {
    this.#loading = this.#loading.catch(() => {}).then(() => this.#load());
    return this.#loading;
  }

  /** @returns {{ needsRestart: boolean, isComplete: boolean }} needsRestart は、TypeScriptが古い答えを覚えているか */
  async refresh() {
    const isComplete = await this.load();
    const needsRestart = this.#isStale;
    this.#isStale = false;
    return { needsRestart, isComplete };
  }

  async #load() {
    const files = new Map();
    let isComplete = true;
    for (const path of await this.#fs('listFiles', '/')) {
      if (!path.endsWith(`/${INDEX}`)) continue;
      const root = path.slice(0, -INDEX.length); // 末尾は /
      const { packages, imports } = JSON.parse(await this.#fs('readFile', path, 'utf-8'));
      const manifest = await this.#fs('readFile', `${root}package.json`, 'utf-8').then(JSON.parse).catch(() => ({}));
      const collected = await collectTypes({
        packages,
        specifiers: Object.keys(imports),
        ranges: { ...manifest.dependencies, ...manifest.devDependencies },
        fetchText,
      });
      isComplete &&= collected.isComplete;
      for (const [file, text] of collected.files) files.set(`${root}node_modules/${file}`, { text, bytes: new TextEncoder().encode(text) });
    }
    const isSame = files.size === this.#files.size && [...files].every(([path, { text }]) => this.#files.get(path)?.text === text);
    this.#files = files;
    this.#directories = new Map();
    for (const path of files.keys()) this.#addToParent(path, 'file');
    if (this.#wasAsked && !isSame) this.#isStale = true;
    return isComplete;
  }

  #addToParent(path, type) {
    const at = path.lastIndexOf('/');
    const parent = path.slice(0, at);
    const isNew = !this.#directories.has(parent);
    if (isNew) this.#directories.set(parent, new Map());
    this.#directories.get(parent).set(path.slice(at + 1), type);
    if (isNew && !parent.endsWith('/node_modules')) this.#addToParent(parent, 'dir');
  }

  stat(path) {
    if (path.includes('/node_modules/')) this.#wasAsked = true;
    const file = this.#files.get(path);
    if (file) return { type: 'file', size: file.bytes.length, mtime: 1, readonly: true };
    // node_modules 自体は、コンテナに実物がある
    if (this.#directories.has(path) && !path.endsWith('/node_modules')) return { type: 'dir', size: 0, mtime: 1, readonly: true };
    return undefined;
  }

  readFile(path) { return this.#files.get(path)?.bytes; }

  /** @returns [[名前, 種類]]。このディレクトリに見せるものがなければ空 */
  readDirectory(path) { return [...this.#directories.get(path) ?? []]; }
}
