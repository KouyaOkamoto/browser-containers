import { normalizeRef, parseEnv } from '../core/container-options.js';
import { ContainerError } from '../core/errors.js';
import { createLayer, imageId, layerSize, saveImage, sha256 } from '../core/image.js';
import { languageOf } from '../core/language.js';
import { normalizePath } from '../core/overlay-fs.js';
import { targetOf } from '../java/runtime.js';
import { readTar, writeTar } from './tar.js';

/** どのポートでどのファイルを動かすか。Dockerの設定には置き場所がないので、ラベルに書く。 */
const SERVERS = 'browser-containers.servers';
const WHITEOUT = '.wh.';
const OPAQUE = '.wh..wh..opq';

const toJson = (value) => new TextEncoder().encode(JSON.stringify(value));
const digestOf = async (bytes) => `sha256:${await sha256(bytes)}`;
const splitPath = (path) => [path.slice(0, path.lastIndexOf('/') + 1), path.slice(path.lastIndexOf('/') + 1)];

/** レイヤーを、Dockerと同じ書き方のtarにする。消した印は .wh.名前 という空のファイルになる。 */
async function packLayer(store, { entries }) {
  const files = [];
  for (const { path, type, hash, mtime, opaque } of entries) {
    const [directory, base] = splitPath(path.slice(1));
    if (base.startsWith(WHITEOUT)) throw new ContainerError('EINVAL', `${WHITEOUT} で始まる名前のファイルは save できません: ${path}`);
    if (type === 'whiteout') files.push({ name: directory + WHITEOUT + base, body: new Uint8Array(), mtime });
    else if (type === 'dir') {
      files.push({ name: directory + base, mtime });
      if (opaque) files.push({ name: `${directory}${base}/${OPAQUE}`, body: new Uint8Array(), mtime });
    } else {
      const body = await store.getBlob(hash);
      if (!body) throw new ContainerError('EIO', `本体が失われています: ${path}`);
      files.push({ name: directory + base, body, mtime });
    }
  }
  return writeTar(files);
}

function unpackLayer(tar) {
  const items = new Map();
  for (const { name, type, mtime, body } of readTar(tar)) {
    const path = normalizePath(`/${name}`);
    const [directory, base] = splitPath(path);
    if (path === '/') continue;
    if (type === 'other') throw new ContainerError('EARCHIVE', `リンクなどの特別なファイルには対応していません: ${path}`);
    if (base === OPAQUE) {
      const parent = directory.slice(0, -1);
      items.set(parent, { entry: { mtime, ...items.get(parent)?.entry, path: parent, type: 'dir', opaque: true } });
    } else if (base.startsWith(WHITEOUT)) {
      const target = directory + base.slice(WHITEOUT.length);
      items.set(target, { entry: { path: target, type: 'whiteout', mtime } });
    } else {
      items.set(path, type === 'dir' ? { entry: { path, type, mtime } } : { entry: { path, type, mtime }, body });
    }
  }
  return [...items.values()];
}

/** イメージを、docker save と同じ構成の1つのtarにする。共通のレイヤーは1度だけ入れる。 */
export async function packImages(store, images) {
  const packed = new Map(); // レイヤーのID → { path, digest, mtime }
  const files = [];
  const manifest = [];
  for (const { ref, layers, servers, env, workdir, history = [] } of images) {
    for (const id of layers) {
      if (packed.has(id)) continue;
      const layer = await store.getLayer(id);
      if (!layer) throw new ContainerError('ENOLAYER', `レイヤーがありません: ${id.slice(0, 12)}`);
      const body = await packLayer(store, layer);
      const path = `${id}/layer.tar`;
      files.push({ name: path, body });
      packed.set(id, { path, digest: await digestOf(body), mtime: Math.max(0, ...layer.entries.map((e) => e.mtime ?? 0)) });
    }
    const used = layers.map((id) => packed.get(id));
    const isComplete = history.filter((h) => h.layer).map((h) => h.layer).join() === layers.join();
    const entry = Object.values(servers)[0];
    const config = toJson({
      architecture: 'amd64', // Dockerが読み込むときに要る。中身はCPUの種類によらない
      os: 'linux',
      created: new Date(Math.max(0, ...used.map(({ mtime }) => mtime))).toISOString(),
      config: {
        Env: Object.entries(env ?? {}).map(([name, value]) => `${name}=${value}`),
        WorkingDir: workdir ?? '',
        ...(entry && { Cmd: commandOf(entry, workdir) }),
        ExposedPorts: Object.fromEntries(Object.keys(servers).map((port) => [`${port}/tcp`, {}])),
        Labels: { [SERVERS]: JSON.stringify(servers) },
      },
      rootfs: { type: 'layers', diff_ids: used.map(({ digest }) => digest) },
      ...(isComplete && {
        history: history.map(({ instruction, layer }) => ({ created_by: instruction, ...(!layer && { empty_layer: true }) })),
      }),
    });
    const name = `${await sha256(config)}.json`;
    if (!files.some((file) => file.name === name)) files.push({ name, body: config });
    manifest.push({
      Config: name,
      RepoTags: [/:[^/]*$/.test(ref) ? ref : `${ref}:latest`],
      Layers: used.map(({ path }) => path),
    });
  }
  return writeTar([...files, { name: 'manifest.json', body: toJson(manifest) }]);
}

/** 本物のDockerで見たときに分かるように書いておく。このシステムは、ラベルの方を使う。 */
function commandOf(entry, workdir = '/') {
  if (entry.endsWith('.wasm')) return [entry];
  if (!entry.endsWith('.class')) return [{ javascript: 'node', python: 'python', java: 'java' }[languageOf(entry).name], entry];
  return ['java', '-cp', workdir, targetOf(entry, workdir)];
}

async function gunzip(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    throw new ContainerError('EARCHIVE', 'ファイルが壊れています（圧縮を解けません）');
  }
}

function readServers(text) {
  const servers = JSON.parse(text);
  for (const [port, path] of Object.entries(servers)) {
    if (!/^\d{1,5}$/.test(port) || port < 1 || port > 65535 || typeof path !== 'string' || !path.startsWith('/')) {
      throw new Error(`サーバーの設定: ${port}`);
    }
  }
  return servers;
}

/**
 * save で作ったファイルを読む。まだ何も保存しない。
 * @returns {Promise<{ ref, layers: { layer, blobs }[], servers, env, workdir, history }[]>}
 */
export async function unpackImages(bytes) {
  const files = new Map();
  try {
    for (const { name, body } of readTar(await gunzip(bytes))) files.set(name.replace(/^\.\//, ''), body);
  } catch (error) {
    if (files.size || error.code !== 'EARCHIVE') throw error;
    throw new ContainerError('EARCHIVE', `イメージのファイルとして読めません。save で作ったファイルを選んでください: ${error.detail}`);
  }
  const read = (name) => {
    if (!files.has(name)) throw new ContainerError('EARCHIVE', `イメージのファイルではないか、壊れています（${name} がありません）。save で作ったファイルを選んでください`);
    return files.get(name);
  };
  const readJson = (name) => {
    try {
      return JSON.parse(new TextDecoder().decode(read(name)));
    } catch (error) {
      if (error instanceof ContainerError) throw error;
      throw new ContainerError('EARCHIVE', `ファイルが壊れています（${name} を読めません）`);
    }
  };

  const unpacked = new Map(); // tarの中の場所 → { digest, layer, blobs, size }
  const images = [];
  for (const { Config, RepoTags, Layers } of readJson('manifest.json')) {
    const { config = {}, rootfs, history = [] } = readJson(Config);
    const label = config.Labels?.[SERVERS];
    if (label === undefined) {
      throw new ContainerError('EARCHIVE', `本物のDockerで作ったイメージは使えません: ${RepoTags?.[0] ?? Config}`);
    }
    const layers = [];
    for (const [i, path] of Layers.entries()) {
      if (!unpacked.has(path)) {
        const tar = await gunzip(read(path));
        const items = unpackLayer(tar);
        unpacked.set(path, { digest: await digestOf(tar), size: layerSize(items), ...await createLayer(items) });
      }
      const found = unpacked.get(path);
      if (found.digest !== rootfs?.diff_ids?.[i]) {
        throw new ContainerError('EARCHIVE', `ファイルが壊れています（レイヤー${i + 1}枚目の中身が、作ったときと違います）`);
      }
      layers.push(found);
    }
    let settings;
    try {
      const rest = [...layers];
      settings = {
        servers: readServers(label),
        env: parseEnv((config.Env ?? []).map((text) => text.split(/=(.*)/s).slice(0, 2))),
        workdir: config.WorkingDir ? normalizePath(config.WorkingDir) : undefined,
        // キャッシュの鍵（key）は入れない。ほかの人の作ったレイヤーを、自分の build で気づかずに使わないため
        history: history.map(({ created_by: instruction, empty_layer: isEmpty }) => {
          const made = isEmpty ? undefined : rest.shift();
          return { instruction: String(instruction), size: made?.size ?? 0, ...(made && { layer: made.layer.id }) };
        }),
      };
    } catch (error) {
      throw new ContainerError('EARCHIVE', `イメージの設定を読めません（${error.detail ?? error.message}）`);
    }
    if (!RepoTags?.length) throw new ContainerError('EARCHIVE', 'イメージに名前が付いていません');
    for (const tag of RepoTags) images.push({ ref: normalizeRef(tag), layers, ...settings });
  }
  return images;
}

/**
 * unpackImages の結果を保存する。付属のイメージと名前が重なれば、何も保存せずにエラーにする。
 * @returns {Promise<{ ref, layers: number, added: number, status: 'new' | 'same' | 'replaced' }[]>}
 */
export async function storeImages(store, images) {
  const planned = [];
  for (const { layers, ...image } of images) {
    const config = { ...image, layers: layers.map(({ layer }) => layer.id) };
    const existing = await store.getImage(image.ref);
    const isSame = existing?.id === await imageId(config);
    if (existing?.builtin && !isSame) {
      throw new ContainerError('EBUSY', `${image.ref} は付属のイメージと同じ名前なので、読み込めません。渡す側で tag で別の名前を付けてから save してください`);
    }
    planned.push({ config, layers, status: isSame ? 'same' : existing ? 'replaced' : 'new' });
  }
  const results = [];
  for (const { config, layers, status } of planned) {
    let added = 0;
    if (status !== 'same') {
      for (const { layer, blobs } of layers) {
        if (!await store.getLayer(layer.id)) added += 1;
        await store.putLayer(layer, blobs);
      }
      await saveImage(store, config.ref, config);
    }
    results.push({ ref: config.ref, layers: layers.length, added, status });
  }
  return results;
}
