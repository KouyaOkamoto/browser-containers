import { parseEnv } from '../core/container-options.js';
import { ContainerError } from '../core/errors.js';
import { invokeFs } from '../core/fs-protocol.js';
import { languageOf } from '../core/language.js';
import { layerSize, saveLayer, sha256 } from '../core/image.js';
import { OverlayFS, normalizePath, parentOf } from '../core/overlay-fs.js';
import { MemoryStore } from '../core/store-memory.js';
import { readBytes } from '../folder/scan.js';
import { npm } from '../npm/cli.js';
import { INDEX } from '../npm/packages.js';
import { ContainerShell } from '../shell/container-shell.js';
import { parseMixedOptions, tokenize } from '../shell/parse.js';
import { parseDockerfile, parseJsonForm } from './parse.js';

export const DOCKERFILE = 'Dockerfile';

/** 動き方が変わらないので読み飛ばす命令。 */
const IGNORED = new Set(['LABEL', 'MAINTAINER', 'USER', 'HEALTHCHECK', 'STOPSIGNAL']);
const UNSUPPORTED = {
  ADD: '代わりに COPY を使ってください',
  ENTRYPOINT: '代わりに CMD を使ってください',
  VOLUME: 'ボリュームは run -v か compose.yaml で指定してください',
};

/** 作っている途中のレイヤーはメモリに置き、最後まで成功したときだけ保存できるようにする。 */
class DraftStore extends MemoryStore {
  added = []; // [{ layer, blobs }]
  #base;

  constructor(base) {
    super();
    this.#base = base;
  }

  async getBlob(hash) { return await super.getBlob(hash) ?? this.#base.getBlob(hash); }
  async getLayer(id) { return await super.getLayer(id) ?? this.#base.getLayer(id); }
  async putLayer(layer, blobs) {
    this.added.push({ layer, blobs });
    await super.putLayer(layer, blobs);
  }
}

const join = (directory, path) => normalizePath(path.startsWith('/') ? path : `${directory}/${path}`);
const joined = (directory, name) => (directory === '/' ? `/${name}` : `${directory}/${name}`);

/**
 * COPY の元を探す。
 * @param files Map(相対パス → File)
 * @returns {{ path: string, isDir: boolean }[]}
 */
export function matchSources(files, pattern) {
  const parts = pattern.split('/').filter((part) => part && part !== '.');
  if (parts.includes('..')) throw new ContainerError('EINVAL', `フォルダーの外はコピーできません: ${pattern}`);
  if (!parts.length) return [{ path: '', isDir: true }];
  const expression = new RegExp(`^${parts.map((part) => part
    .replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')).join('/')}$`);
  const found = new Map();
  for (const file of files.keys()) {
    const segments = file.split('/');
    const path = segments.slice(0, parts.length).join('/');
    if (segments.length >= parts.length && expression.test(path)) found.set(path, segments.length > parts.length);
  }
  if (!found.size) {
    throw new ContainerError('ENOENT', `フォルダーに見つかりません: ${pattern}（. で始まるものと node_modules は取り込みません）`);
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, isDir]) => ({ path, isDir }));
}

/**
 * CMD の単語から、サーバーのファイルとポートを読み取る。
 *   node server.js ／ python main.py ／ uvicorn main:app --port 80 ／ fastapi run main.py --port 80
 *   /app.wasm ／ java Main.java ／ java -cp . com.example.Main（RUN javac で作った .class を使う）
 */
export function parseCommand([program, ...words]) {
  const unsupported = () => new ContainerError('ENOSYS',
    'CMD に書けるのは、サーバーのファイル1つだけです。例: CMD ["node", "server.js"]、CMD ["uvicorn", "main:app", "--port", "8000"]');
  if (['uvicorn', 'fastapi'].includes(program)) {
    if (program === 'fastapi' && !['run', 'dev'].includes(words.shift())) throw unsupported();
    const { options, rest } = parseMixedOptions(words, {
      flags: ['--reload', '--proxy-headers'], values: ['--host', '--port', '--workers', '--log-level'],
    });
    const port = options['--port'];
    if (rest.length !== 1 || (port !== undefined && !/^[1-9]\d{0,4}$/.test(port))) throw unsupported();
    if (program === 'fastapi') return { file: rest[0], port };
    const [, module, name] = /^([\w.]+):(\w+)$/.exec(rest[0]) ?? [];
    if (!module) throw unsupported();
    if (!['app', 'application'].includes(name)) throw new ContainerError('ENOSYS', `アプリの変数の名前は app にしてください: ${rest[0]}`);
    return { file: `${module.replaceAll('.', '/')}.py`, port };
  }
  if (program === 'java') {
    if (['-cp', '-classpath'].includes(words[0])) words.splice(0, 2);
    if (words.length !== 1 || !/^[\w./]+$/.test(words[0])) throw unsupported();
    return { file: words[0].endsWith('.java') ? words[0] : `${words[0].replaceAll('.', '/')}.class` };
  }
  const files = ['node', 'python', 'python3'].includes(program) ? words : [program, ...words];
  if (files.length !== 1 || !/\.([cm]?js|tsx?|jsx|py|java|wasm)$/.test(files[0])) throw unsupported();
  return { file: files[0] };
}

class Build {
  #store;
  #files;
  #cache;
  #onStep;
  #contents = new Map(); // 相対パス → { body, hash }

  constructor({ store, files, cache, onStep }) {
    this.#store = store;
    this.#files = files;
    this.#cache = cache;
    this.#onStep = onStep;
  }

  layers;
  history;
  env;
  workdir;
  servers;
  #command;
  #ports = [];

  start(base) {
    this.layers = [...base.layers];
    this.history = [...base.history ?? []];
    this.env = { ...base.env };
    this.workdir = base.workdir ?? '/';
    this.servers = base.servers;
  }

  /** ファイルを変える処理を1枚のレイヤーにする。同じことを前にしていれば、そのレイヤーを使う。 */
  async #layer(text, inputs, change) {
    const key = await sha256(JSON.stringify([this.layers, this.env, this.workdir, text, inputs]));
    let entry = this.#cache.get(key);
    const isCached = entry !== undefined;
    let output = '';
    if (!isCached) {
      const id = `step:${key}`;
      const fs = await OverlayFS.open({ store: this.#store, containerId: id, layerIds: this.layers });
      output = await change(fs) ?? '';
      const items = await this.#store.snapshotUpper(id);
      entry = {
        instruction: text, key, size: layerSize(items), layer: items.length ? await saveLayer(this.#store, items) : undefined,
      };
    }
    if (entry.layer) this.layers.push(entry.layer);
    this.history.push(entry);
    return { isCached, output, isEmpty: !entry.layer };
  }

  async execute({ name, args, text }) {
    switch (name) {
      case 'RUN': return this.#run(args, text);
      case 'COPY': return this.#copy(args, text);
      case 'WORKDIR': {
        const [path, extra] = tokenize(args, this.env);
        if (typeof path !== 'string' || extra !== undefined) throw new ContainerError('EUSAGE', 'WORKDIR /パス の形で書いてください');
        this.workdir = join(this.workdir, path);
        return this.#layer(text, null, async (fs) => { await fs.mkdir(this.workdir, { recursive: true }); });
      }
      case 'ENV': {
        const words = tokenize(args, this.env);
        const entries = words.every((word) => /^\w+=/.test(word))
          ? words.map((word) => word.split(/=(.*)/s).slice(0, 2))
          : [[words[0], words.slice(1).join(' ') || undefined]]; // 古い書き方: ENV 名前 値
        Object.assign(this.env, parseEnv(entries));
        this.history.push({ instruction: text, size: 0 });
        return {};
      }
      case 'EXPOSE':
        for (const word of tokenize(args, this.env)) {
          const port = /^(\d{1,5})(?:\/tcp)?$/.exec(word)?.[1];
          if (!port || Number(port) < 1 || Number(port) > 65535) throw new ContainerError('EINVAL', `ポート番号が正しくありません: ${word}`);
          this.#ports.push(port);
        }
        this.history.push({ instruction: text, size: 0 });
        return {};
      case 'CMD':
        this.#command = this.#readCommand(args);
        this.history.push({ instruction: text, size: 0 });
        return {};
      case 'FROM':
        throw new ContainerError('ENOSYS', '2つ目の FROM（マルチステージビルド）には対応していません');
      default:
        if (IGNORED.has(name)) return { isIgnored: true };
        throw new ContainerError('ENOSYS', `${name} には対応していません${UNSUPPORTED[name] ? `。${UNSUPPORTED[name]}` : ''}`);
    }
  }

  /** CMD から、サーバーのファイルと、書かれていればポートを取り出す。 */
  #readCommand(args) {
    const { file, port } = parseCommand(parseJsonForm(args) ?? tokenize(args));
    return { entry: join(this.workdir, file), port };
  }

  #shell(fs) {
    const reject = () => { throw new ContainerError('ENOSYS', 'RUN の中では使えません'); };
    // コンテナはまだないので、作りかけのファイルシステムにだけつなぐ
    return {
      engine: { fs: (id, method, ...args) => invokeFs(fs, method, args), restartServers: async () => {} },
      container: { id: 'build', name: 'build', image: '', workdir: this.workdir, env: this.env },
      openEditor: reject,
      fetch: reject,
    };
  }

  #run(args, text) {
    const words = parseJsonForm(args);
    return this.#layer(text, null, (fs) => {
      const shell = new ContainerShell(this.#shell(fs));
      return words ? shell.execute(words[0], words.slice(1)) : shell.evaluate(args);
    });
  }

  async #read(path) {
    if (!this.#contents.has(path)) {
      const body = await readBytes(this.#files.get(path));
      this.#contents.set(path, { body, hash: await sha256(body) });
    }
    return this.#contents.get(path);
  }

  async #copy(args, text) {
    const words = parseJsonForm(args) ?? tokenize(args, this.env);
    const option = words.find((word) => typeof word !== 'string' || word.startsWith('--'));
    if (option) throw new ContainerError('ENOSYS', `COPY の ${option.op ?? option} には対応していません`);
    if (words.length < 2) throw new ContainerError('EUSAGE', 'COPY 元 先 の形で書いてください。例: COPY . .');
    const destination = words.pop();
    const sources = words.flatMap((pattern) => matchSources(this.#files, pattern));
    const listed = sources.flatMap(({ path, isDir }) => (isDir
      ? [...this.#files.keys()].filter((file) => !path || file.startsWith(`${path}/`)).sort()
        .map((file) => ({ file, inside: path ? file.slice(path.length + 1) : file }))
      : [{ file: path }]));
    const inputs = [];
    for (const { file } of listed) inputs.push([file, (await this.#read(file)).hash]);

    return this.#layer(text, inputs, async (fs) => {
      const target = join(this.workdir, destination);
      const isDirectory = /(^|\/)\.?$/.test(destination) || sources.length > 1
        || (await fs.exists(target) && (await fs.stat(target)).type === 'dir');
      for (const { file, inside } of listed) {
        const path = inside ? joined(target, inside) : isDirectory ? joined(target, file.split('/').at(-1)) : target;
        await fs.mkdir(parentOf(path), { recursive: true });
        await fs.writeFile(path, (await this.#read(file)).body);
      }
    });
  }

  /**
   * npm install の後に COPY したソースが、hono/cors のような入口を使っていれば足す。
   * パッケージは丸ごとではなく、使う入口だけを入れているため。
   */
  async completePackages() {
    const path = joined(this.workdir, INDEX);
    const fs = await OverlayFS.open({ store: this.#store, containerId: 'check', layerIds: this.layers });
    if (!await fs.exists(path)) return;
    const { isCached, isEmpty } = await this.#layer('（ソースの import に合わせて、パッケージの入口を追加）', null, async (target) => {
      const { engine, container } = this.#shell(target);
      await npm(['install'], { engine, container, cwd: this.workdir });
    });
    if (isEmpty) this.history.pop();
    else this.#onStep(`${this.history.at(-1).instruction}${isCached ? '　CACHED' : ''}`, { isCached });
  }

  /** CMD と EXPOSE から、どのポートで何を動かすかを決める。 */
  async resolveServers() {
    if (!this.#command && !this.#ports.length) return;
    const entries = [...new Set(Object.values(this.servers))];
    if (!this.#command && entries.length !== 1) {
      throw new ContainerError('EINVAL', '動かすサーバーを、CMD ["node", "server.js"] のように書いてください');
    }
    const entry = this.#command?.entry ?? entries[0];
    const fs = await OverlayFS.open({ store: this.#store, containerId: 'check', layerIds: this.layers });
    if (!await fs.exists(entry)) throw new ContainerError('ENOENT', `CMD のファイルがイメージの中にありません: ${entry}${entry.endsWith('.class') ? '（先に RUN javac Main.java のようにコンパイルしてください）' : ''}`);
    const inherited = Object.keys(this.servers);
    const fallback = languageOf(entry).port;
    const ports = this.#command?.port ? [this.#command.port] : this.#ports.length ? this.#ports : inherited.length ? inherited : [fallback];
    this.servers = Object.fromEntries(ports.map((port) => [port, entry]));
  }
}

/**
 * Dockerfileからイメージの中身を作る。まだ何も保存しない。
 * @param files Map(相対パス → File)。Dockerfile を含むこと
 * @param onStep 1行終わるごとに呼ばれる (表示する文字, { isCached })
 * @returns {{ config: { layers, servers, env, workdir, history }, added: { layer, blobs }[] }}
 */
export async function buildDockerfile({ store, files, findImage, noCache = false, onStep = () => {} }) {
  const file = files.get(DOCKERFILE);
  if (!file) throw new ContainerError('ENOENT', `フォルダーの直下に ${DOCKERFILE} がありません`);
  const [from, ...instructions] = parseDockerfile(await file.text());
  if (from?.name !== 'FROM') throw new ContainerError('EBUILD', `${DOCKERFILE} は、FROM イメージ から始めてください`);

  // Dockerfile自体はコピーしない。書き換えるたびに COPY . . のキャッシュが使えなくなるため
  const context = new Map([...files].filter(([path]) => path !== DOCKERFILE));
  const cache = new Map();
  if (!noCache) {
    for (const { history = [] } of await store.listImages()) {
      for (const entry of history) if (entry.key) cache.set(entry.key, entry);
    }
  }
  const draft = new DraftStore(store);
  const build = new Build({ store: draft, files: context, cache, onStep });
  const total = instructions.length + 1;
  let current = from;
  try {
    const [ref, as, , ...extra] = from.args.split(/\s+/);
    if (!ref || ref.startsWith('--') || extra.length || (as && as.toUpperCase() !== 'AS')) {
      throw new ContainerError('EUSAGE', 'FROM イメージ の形で書いてください');
    }
    build.start(ref === 'scratch' ? { layers: [], servers: {} } : await findImage(ref));
    onStep(`[1/${total}] ${from.text}`, { isCached: true });
    for (const [i, instruction] of instructions.entries()) {
      current = instruction;
      const { isCached = false, isIgnored, output, isEmpty } = await build.execute(instruction);
      const note = isIgnored ? '　（読み飛ばしました）' : isCached ? '　CACHED' : '';
      onStep(`[${i + 2}/${total}] ${instruction.text}${note}${output?.trim() ? `\n${output.trimEnd()}` : ''}`, {
        isCached: isCached || isEmpty === undefined,
      });
    }
    await build.completePackages();
    current = undefined;
    await build.resolveServers();
  } catch (error) {
    const place = current ? `${DOCKERFILE} の${current.line}行目: ${current.text}\n` : `${DOCKERFILE}: `;
    throw new ContainerError('EBUILD', place + (error.detail ?? error.message));
  }
  const { layers, servers, env, workdir, history } = build;
  return { config: { layers, servers, env, workdir, history }, added: draft.added };
}
