import { isModule } from '../build/compile.js';
import { ContainerError } from '../core/errors.js';
import { acquire } from '../core/locks.js';
import { pickName } from '../core/names.js';
import { parentOf } from '../core/overlay-fs.js';
import { Cdn } from '../npm/cdn.js';
import { readManifest, syncPackages } from '../npm/packages.js';
import { containerProject, draftProject } from '../npm/project.js';
import { installRequirements, parseRequirements } from '../python/pip.js';
import { RUNTIME_FILE } from '../python/runtime.js';
import { LinkStore } from './link-store.js';
import { APP_DIR, CONFIG, readProject } from './project.js';
import { diffFiles, readBytes, sameBytes, scanFolder, stampOf } from './scan.js';
import { serveSync } from './sync-request.js';
import { watchFolder } from './watch.js';

const READ = { mode: 'read' };
const stampsOf = (files) => Object.fromEntries([...files].map(([path, file]) => [path, stampOf(file)]));
const summarize = (paths) => paths.slice(0, 3).join('、') + (paths.length > 3 ? ` ほか${paths.length - 3}件` : '');

/** イメージにする前の中身を、コンテナのファイルと同じ呼び方で扱う。@param base もとのイメージのファイル */
const draftFiles = (contents, base) => async (method, path, ...args) => {
  const isOwn = Object.hasOwn(contents, path);
  if (method === 'writeFile') contents[path] = args[0];
  else if (method === 'rm') delete contents[path];
  else if (method === 'exists') return isOwn || base.exists(path);
  else if (method === 'readFile') {
    if (!isOwn) return base.readFile(path, ...args);
    return args[0] && typeof contents[path] !== 'string' ? new TextDecoder(args[0]).decode(contents[path]) : contents[path];
  }
  return undefined; // ディレクトリは、ファイルと一緒に作られる
};

/** フォルダーを選んでもらう。利用者の操作の直後に呼ぶこと。 @returns キャンセルされたら undefined */
export async function pickFolder() {
  if (!globalThis.showDirectoryPicker) {
    throw new ContainerError('ENOSYS', 'このブラウザはフォルダーの読み込みに対応していません。PC版のChromeかEdgeを使ってください');
  }
  try {
    return await showDirectoryPicker(READ);
  } catch (error) {
    if (error.name === 'AbortError') return undefined;
    throw error;
  }
}

/**
 * 手元のフォルダーをコンテナにし、変更を写し続ける。
 * 写すのはフォルダーからコンテナへの一方向だけで、フォルダーには書き込まない。
 */
export class Folders {
  #engine;
  #start;
  #notify;
  #store;
  #cdn = new Cdn();
  #watching = new Map(); // コンテナID → { sync, stop }

  /**
   * @param start コンテナを起動する関数
   * @param notify 利用者に知らせる関数 (message, { error })
   */
  static async create({ engine, start, notify }) {
    const folders = new Folders();
    folders.#engine = engine;
    folders.#start = start;
    folders.#notify = notify;
    folders.#store = await LinkStore.open();
    serveSync((id) => folders.#findSync(id));
    return folders;
  }

  /** 選ばれたフォルダーをコンテナにする。前にも開いたフォルダーなら、監視を再開する。 */
  async open(handle) {
    const containers = await this.#engine.ps();
    for (const link of await this.#store.list()) {
      const linked = containers.find((c) => c.id === link.id);
      if (linked && !linked.compose && await link.handle.isSameEntry(handle)) return this.reopen(linked);
    }
    const files = await scanFolder(handle);
    const config = await readProject(files);
    const name = pickName(handle.name, containers.map((c) => c.name));
    const container = await this.add({ name, handle, files, config });
    const ports = Object.keys(container.servers).map((port) => `:${port}`).join(' ');
    return `${name} を起動しました（${ports}、${files.size}ファイル）。保存すると自動で反映します`;
  }

  /**
   * フォルダーからコンテナを作って起動し、監視を始める。
   * @param files scanFolder の結果
   * @param config readProject の結果
   */
  async add({ name, handle, files, config: { from, servers, env, volumes }, compose }) {
    const contents = {};
    for (const [path, file] of files) contents[`${APP_DIR}/${path}`] = await readBytes(file);
    await this.#installPackages(name, draftProject(contents, APP_DIR), from === 'static');
    await this.#installRequirements(name, draftFiles(contents, await this.#engine.openImage(from)));
    // 付属のイメージと名前がぶつからないようにする
    const ref = `folder/${name}`;
    await this.#engine.build({ ref, from, files: contents, servers });
    const container = await this.#engine.create({ name, image: ref, workdir: APP_DIR, env, volumes, compose });
    await this.#store.put({ id: container.id, handle, stamps: stampsOf(files) });
    await this.#start(container.id);
    await this.#watch(container);
    return container;
  }

  /** すでにあるコンテナの監視を再開する。ブラウザが許可を求めることがある。 */
  async reopen({ id, name, running }) {
    const link = await this.#store.get(id);
    if (!link) throw new ContainerError('ENOFOLDER', `${name} は、フォルダーから作ったコンテナではありません`);
    if (await link.handle.requestPermission(READ) !== 'granted') {
      throw new ContainerError('EACCES', 'フォルダーを読む許可がありません');
    }
    if (!running) await this.#start(id);
    if (!await this.#watch({ id, name })) return `${name} は、別のタブで監視しています`;
    await this.#watching.get(id).sync();
    return `${name} のフォルダーを監視しています`;
  }

  /** ページを開き直したとき、許可が残っているフォルダーの監視を再開する。 */
  async resume() {
    const containers = await this.#engine.ps();
    const expired = new Set(); // Composeでは、プロジェクトごとに1度だけ知らせる
    for (const { id, handle } of await this.#store.list()) {
      const container = containers.find((c) => c.id === id);
      if (!container) {
        await this.#store.delete(id);
      } else if (await handle.queryPermission(READ) === 'granted') {
        if (await this.#watch(container)) await this.#watching.get(id).sync();
      } else {
        expired.add(container.compose
          ? `${container.compose.project} のフォルダーは、許可が切れたため監視していません。compose -p ${container.compose.project} up で再開できます`
          : `${container.name} のフォルダーは、許可が切れたため監視していません。open ${container.name} で再開できます`);
      }
    }
    for (const message of expired) this.#notify(message);
  }

  /** コンテナの一覧が変わったときに呼ぶ。消えたものは忘れ、起動したものには溜まった変更を写す。 */
  async update(containers) {
    for (const [id, { sync, stop }] of [...this.#watching]) {
      const container = containers.find((c) => c.id === id);
      if (container?.running) {
        await sync();
      } else if (!container) {
        this.#watching.delete(id);
        await stop();
        await this.#store.delete(id);
      }
    }
  }

  /** エディターが手元に保存したときに呼ばれる。止まっていた監視は、許可があれば再開する。 */
  async #findSync(id) {
    if (!this.#watching.has(id)) {
      const link = await this.#store.get(id);
      const container = (await this.#engine.ps()).find((c) => c.id === id);
      if (!link || !container?.running || await link.handle.queryPermission(READ) !== 'granted') return undefined;
      if (!await this.#watch(container)) return undefined;
    }
    return this.#watching.get(id)?.sync;
  }

  /** @returns 別のタブが監視していて、始められなければ false */
  async #watch({ id, name }) {
    if (this.#watching.has(id)) return true;
    // 複数のタブが同じ変更を写して、何度も再起動するのを防ぐ
    const release = await acquire(`bc:folder:${id}`, { ifAvailable: true });
    if (!release) return false;
    let queue = Promise.resolve();
    const sync = () => {
      queue = queue.then(() => this.#sync(id, name)).catch((error) => {
        // 保存の途中を読んだ場合は、続く通知でやり直せる
        if (error.name === 'NotFoundError' || error.code === 'ENOTRUNNING') return;
        this.#notify(`${name}: 変更を反映できませんでした（${error.message}）`, { error: true });
      });
      return queue;
    };
    const { handle } = await this.#store.get(id);
    const unwatch = await watchFolder(handle, sync);
    this.#watching.set(id, {
      sync,
      stop: async () => {
        unwatch();
        await release();
      },
    });
    return true;
  }

  /** package.json の dependencies を入れる。失敗しても、コンテナは動かして直せるようにする。 */
  async #installPackages(name, project, isStatic) {
    try {
      const { dependencies = {}, devDependencies = {} } = await readManifest(project);
      const { added, failed, missing, broken } = await syncPackages(project, { cdn: this.#cdn, dependencies });
      if (added.length) this.#notify(`${name}: パッケージを入れました（${added.join('、')}）`);
      for (const message of failed) this.#notify(`${name}: ${message}`, { error: true });
      // サーバーなら起動の失敗として出る。静的サイトではブラウザの中でしか分からないので、ここで知らせる
      if (isStatic) for (const message of broken) this.#notify(`${name}: ${message}`, { error: true });
      const unknown = missing.filter((other) => !Object.hasOwn(devDependencies, other));
      if (isStatic && unknown.length) {
        this.#notify(`${name}: package.json の dependencies にありません: ${unknown.join('、')}`, { error: true });
      }
    } catch (error) {
      this.#notify(`${name}: パッケージを入れられませんでした（${error.message}）`, { error: true });
    }
  }

  /** requirements.txt のパッケージを入れる。Pythonのイメージでなければ何もしない。 */
  async #installRequirements(name, fs) {
    try {
      if (!await fs('exists', RUNTIME_FILE)) return;
      const path = `${APP_DIR}/requirements.txt`;
      const requirements = await fs('exists', path) ? parseRequirements(await fs('readFile', path, 'utf-8')) : [];
      const added = await installRequirements(fs, requirements, { onStart: () => this.#notify(`${name}: パッケージを入れています…`) });
      if (added?.length) this.#notify(`${name}: パッケージを入れました（${added.join('、')}）`);
    } catch (error) {
      this.#notify(`${name}: パッケージを入れられませんでした（${error.detail ?? error.message}）`, { error: true });
    }
  }

  async #sync(id, name) {
    const link = await this.#store.get(id);
    if (!link) return;
    const files = await scanFolder(link.handle);
    const { changed, removed } = diffFiles(link.stamps, files);
    if (!changed.length && !removed.length) return;

    const fs = (method, path, ...args) => this.#engine.fs(id, method, `${APP_DIR}/${path}`, ...args);
    // ファイルが同名のフォルダーに変わることもあるので、先に消す
    for (const path of removed) {
      if (await fs('exists', path)) await fs('rm', path, { recursive: true });
    }
    for (const path of changed) {
      const body = await readBytes(files.get(path));
      if (await fs('exists', path)) {
        if ((await fs('stat', path)).type === 'dir') await fs('rm', path, { recursive: true });
        else if (sameBytes(await fs('readFile', path), body)) continue;
      }
      await this.#engine.fs(id, 'mkdir', parentOf(`${APP_DIR}/${path}`), { recursive: true });
      await fs('writeFile', path, body);
    }
    await this.#store.update(id, { stamps: stampsOf(files) });
    if ([...changed, ...removed].some((path) => isModule(path) || /\.html$|^(package|tsconfig)\.json$/.test(path))) {
      const isStatic = Object.values((await this.#engine.ps()).find((c) => c.id === id)?.servers ?? {}).includes('/lib/static.js');
      await this.#installPackages(name, containerProject(this.#engine, id, APP_DIR), isStatic);
    }
    if ([...changed, ...removed].includes('requirements.txt')) {
      await this.#installRequirements(name, (method, ...args) => this.#engine.fs(id, method, ...args));
    }
    await this.#engine.restartServers(id);
    this.#notify(`${name}: ${summarize([...changed, ...removed])} の変更を反映しました`);
    if (changed.includes(CONFIG)) {
      const project = (await this.#engine.ps()).find((c) => c.id === id)?.compose?.project;
      this.#notify(`${name}: ${CONFIG} の変更は、${project ? `compose -p ${project} up と打つ` : `rm -f ${name} してから open し直す`}と反映されます`);
    }
  }
}
