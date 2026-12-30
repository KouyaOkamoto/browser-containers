import { ContainerError } from '../core/errors.js';
import { normalizePath, parentOf } from '../core/overlay-fs.js';
import { LocalFolder } from '../folder/local-folder.js';
import { APP_DIR } from '../folder/project.js';
import { isIgnored, sameBytes } from '../folder/scan.js';
import { requestSync } from '../folder/sync-request.js';

const WRITE = { mode: 'readwrite' };
const RESTART_DELAY = 100;
const relative = (path) => path.slice(APP_DIR.length + 1);

async function isGranted(handle) {
  if (await handle.queryPermission(WRITE) === 'granted') return true;
  // 利用者の操作の直後でなければ、尋ねること自体が失敗する
  return handle.requestPermission(WRITE).then((state) => state === 'granted', () => false);
}

export function searchPattern({ pattern, isRegExp, isCaseSensitive, isWordMatch }) {
  const source = isRegExp ? pattern : pattern.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  return new RegExp(isWordMatch ? `\\b(?:${source})\\b` : source, isCaseSensitive ? 'gu' : 'giu');
}

/** 行ごとに探す。複数行にまたがる検索には対応しない。 */
export function searchLines(text, pattern, limit) {
  const found = [];
  let count = 0;
  for (const [line, content] of text.split(/\r?\n/).entries()) {
    if (count >= limit) break;
    const matches = [...content.matchAll(pattern)].filter(([matched]) => matched).slice(0, limit - count)
      .map(({ 0: matched, index }) => [index, index + matched.length]);
    count += matches.length;
    if (matches.length) found.push({ line, text: content, matches });
  }
  return found;
}

/**
 * エディターから見たコンテナのファイル。保存したらサーバーを起動し直す。
 * 手元のフォルダーから作ったコンテナでは、確認したうえで手元のファイルを変え、それをコンテナに写す。
 */
export class ContainerFiles {
  #engine;
  #container;
  #links;
  #confirm;
  #types;
  #local;
  #restart;

  /**
   * @param links コンテナと手元のフォルダーの対応（LinkStore）
   * @param confirm 手元の変更を尋ねる関数 (フォルダー名, 内容の一覧) => { accepted, remember }
   * @param types npmパッケージの型定義（TypeFiles）。読み取りにだけ重ねて見せる
   */
  constructor({ engine, container, links, confirm, types }) {
    this.#engine = engine;
    this.#container = container;
    this.#links = links;
    this.#confirm = confirm;
    this.#types = types;
  }

  #fs(method, ...args) { return this.#engine.fs(this.#container.id, method, ...args); }

  async stat(path) {
    const virtual = this.#types?.stat(path);
    if (virtual) return virtual;
    const { type, size, mtime = 0 } = await this.#fs('stat', path);
    return { type, size, mtime };
  }

  async readDirectory(path) {
    const virtual = this.#types?.readDirectory(path) ?? [];
    if (virtual.length && !await this.#fs('exists', path)) return virtual;
    const names = await this.#fs('readdir', path);
    const entries = await Promise.all(names.map(async (name) => [name, (await this.#fs('stat', normalizePath(`${path}/${name}`))).type]));
    return [...new Map([...virtual, ...entries])];
  }

  async readFile(path) { return this.#types?.readFile(path) ?? this.#fs('readFile', path); }

  loadTypes() { return this.#types.refresh(); }

  /** 検索の対象になるファイル。取り込んだパッケージの中は除く。 */
  async listFiles(root) {
    return (await this.#fs('listFiles', root)).filter((path) => !path.includes('/node_modules/'));
  }

  /** @returns [{ path, lines: [{ line, text, matches: [[開始, 終了]] }] }] */
  async search(root, query, limit) {
    const pattern = searchPattern(query);
    const results = [];
    let count = 0;
    for (const path of await this.listFiles(root)) {
      const text = new TextDecoder().decode(await this.readFile(path));
      if (text.includes('\0')) continue; // 画像など
      const lines = searchLines(text, pattern, limit - count);
      count += lines.reduce((sum, { matches }) => sum + matches.length, 0);
      if (lines.length) results.push({ path, lines });
      if (count >= limit) break;
    }
    return results;
  }

  async writeFile(path, bytes, { create = true, overwrite = true } = {}) {
    const exists = await this.#fs('exists', path);
    if (!exists && !create) throw new ContainerError('ENOENT', `見つかりません: ${path}`);
    if (exists && !overwrite) throw new ContainerError('EEXIST', `すでにあります: ${path}`);
    if (await this.#isLocal(path)) {
      const name = relative(path);
      await this.#allow([`${exists ? '更新' : '作成'}: ${name}`]);
      await this.#guard([name]);
      await this.#local.write(name, bytes);
      await this.#sync();
    }
    await this.#put(path, bytes);
  }

  /** 空のディレクトリはコンテナにだけ作る。手元には、中にファイルを作ったときにできる。 */
  createDirectory(path) { return this.#fs('mkdir', path); }

  async delete(path) {
    const { type } = await this.#fs('stat', path);
    const files = type === 'dir' ? await this.#fs('listFiles', path) : [path];
    const locals = [];
    for (const file of files) if (await this.#isLocal(file)) locals.push(relative(file));
    if (locals.length) {
      await this.#allow(locals.map((name) => `削除: ${name}`));
      await this.#guard(locals);
      for (const name of locals) await this.#local.remove(name);
      if (type === 'dir') await this.#local.removeEmpty(relative(path));
      await this.#sync();
    }
    if (await this.#fs('exists', path)) {
      await this.#fs('rm', path, { recursive: true });
      this.#restartSoon();
    }
  }

  async rename(from, to, { overwrite = false } = {}) {
    const { type } = await this.#fs('stat', from);
    if (to.startsWith(`${from}/`)) throw new ContainerError('EINVAL', `自分の中には移せません: ${to}`);
    if (await this.#fs('exists', to) && (!overwrite || type === 'dir')) {
      throw new ContainerError('EEXIST', `すでにあります: ${to}`);
    }
    const sources = type === 'dir' ? await this.#fs('listFiles', from) : [from];
    const moves = [];
    for (const source of sources) {
      const target = to + source.slice(from.length);
      const isLocal = await this.#isLocal(source);
      // 手元のファイルだけが消えるのを防ぐ
      if (isLocal !== await this.#isLocal(target)) {
        throw new ContainerError('EINVAL', `手元のフォルダーと共有しない場所や名前との間では移せません: ${target}`);
      }
      moves.push({ source, target, isLocal, bytes: await this.#fs('readFile', source) });
    }

    const locals = moves.filter(({ isLocal }) => isLocal);
    if (locals.length) {
      await this.#allow(locals.map(({ source, target }) => `移動: ${relative(source)} → ${relative(target)}`));
      await this.#guard(locals.map(({ source }) => relative(source)));
      for (const { source, target, bytes } of locals) {
        // Windowsでは a.ts と A.ts が同じファイルなので、先に消さないと新しいほうが消える
        const isCaseOnly = source.toLowerCase() === target.toLowerCase();
        if (isCaseOnly) await this.#local.remove(relative(source));
        else await this.#guard([relative(target)]);
        await this.#local.write(relative(target), bytes);
        if (!isCaseOnly) await this.#local.remove(relative(source));
      }
      if (type === 'dir') await this.#local.removeEmpty(relative(from));
      await this.#sync();
    }
    if (type === 'dir') await this.#fs('mkdir', to, { recursive: true });
    for (const { target, bytes } of moves) await this.#put(target, bytes);
    if (await this.#fs('exists', from)) await this.#fs('rm', from, { recursive: true });
    this.#restartSoon();
  }

  /** 手元のフォルダーと共有しているファイルか。取り込まないもの（.env など）は、手元にあっても触らない。 */
  async #isLocal(path) {
    if (!path.startsWith(`${APP_DIR}/`) || relative(path).split('/').some(isIgnored)) return false;
    const link = await this.#links.get(this.#container.id);
    if (!link) return false;
    this.#local ??= new LocalFolder(link.handle, async () => (await this.#links.get(this.#container.id)).stamps);
    return true;
  }

  /** 手元を変更してよいか、確認とブラウザの許可を得る。 */
  async #allow(items) {
    const { id } = this.#container;
    const { handle, writeConfirmed } = await this.#links.get(id);
    if (writeConfirmed && await isGranted(handle)) return;
    const { accepted, remember } = await this.#confirm(handle.name, items);
    if (!accepted) throw new ContainerError('ECANCELED', '手元のファイルは変更していません');
    if (!await isGranted(handle)) {
      throw new ContainerError('EACCES', 'ブラウザがフォルダーへの書き込みを許可していないため、変更していません');
    }
    if (remember) await this.#links.update(id, { writeConfirmed: true });
  }

  async #guard(names) {
    try {
      await this.#local.assertUnchanged(names);
    } catch (error) {
      if (error.code === 'ECONFLICT') await this.#sync(); // 最新の内容をエディターで見られるようにする
      throw error;
    }
  }

  #sync() { return requestSync(this.#container.id); }

  /** コンテナに書く。監視しているタブがすでに写していれば何もしない。 */
  async #put(path, bytes) {
    if (await this.#fs('exists', path) && sameBytes(await this.#fs('readFile', path), bytes)) return;
    await this.#fs('mkdir', parentOf(path), { recursive: true });
    await this.#fs('writeFile', path, bytes);
    this.#restartSoon();
  }

  /** 続けて保存されたら、最後に1度だけ起動し直す。 */
  #restartSoon() {
    clearTimeout(this.#restart);
    this.#restart = setTimeout(() => this.#engine.restartServers(this.#container.id).catch(() => {}), RESTART_DELAY);
  }
}
