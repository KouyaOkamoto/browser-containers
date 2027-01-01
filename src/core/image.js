import { ContainerError } from './errors.js';
import { normalizePath, parentOf } from './overlay-fs.js';

export async function sha256(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * [{ entry: { path, type, opaque?, mtime }, body? }] からレイヤーを作る。まだ保存しない。
 * IDは内容から決まる（更新日時は含めない）ので、同じ内容なら同じレイヤーになる。
 */
export async function createLayer(items) {
  const blobs = new Map();
  const entries = [];
  for (const { entry, body } of items) {
    const saved = { path: entry.path, type: entry.type, mtime: entry.mtime };
    if (entry.type === 'file') {
      saved.hash = await sha256(body);
      saved.size = body.length;
      blobs.set(saved.hash, body);
    }
    if (entry.opaque) saved.opaque = true;
    entries.push(saved);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : 1));
  const id = await sha256(JSON.stringify(
    entries.map((e) => [e.path, e.type, e.hash ?? null, e.opaque ?? false]),
  ));
  return { layer: { id, entries }, blobs };
}

/** @returns 保存したレイヤーのID */
export async function saveLayer(store, items) {
  const { layer, blobs } = await createLayer(items);
  await store.putLayer(layer, blobs);
  return layer.id;
}

/** レイヤーに入るファイルの合計バイト数。 */
export const layerSize = (items) => items.reduce((sum, { entry, body }) => sum + (entry.type === 'file' ? body.length : 0), 0);

const isEmpty = (object) => !object || !Object.keys(object).length;

/** 中身と設定が同じなら、同じIDになる。 */
export const imageId = ({ layers, servers, env, workdir }) => sha256(JSON.stringify(
  [layers, servers, ...(isEmpty(env) && !workdir ? [] : [env ?? {}, workdir ?? '/'])]));

/**
 * イメージを保存する。
 *   env、workdir  コンテナに引き継ぐ設定
 *   history       [{ instruction, layer?, size, key? }]。key は Dockerfile のキャッシュを探す手がかり
 *   builtin       付属のイメージか。上書きや削除から守る
 */
export async function saveImage(store, ref, { layers, servers, env, workdir, history, builtin }) {
  const image = {
    ref, id: await imageId({ layers, servers, env, workdir }), layers, servers, env, workdir, history, builtin,
  };
  await store.putImage(image);
  return image;
}

async function loadFile(source) {
  if (typeof source === 'string') return new TextEncoder().encode(source);
  if (source instanceof Uint8Array) return source;
  if (source instanceof URL) {
    const response = await fetch(source);
    if (!response.ok) throw new ContainerError('EIO', `読み込めません（${response.status}）: ${source}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  throw new ContainerError('EINVAL', 'ファイルの中身は文字列、Uint8Array、URLのどれかです');
}

/**
 * イメージ定義から1枚のレイヤーを作り、`from` のイメージに重ねる。
 *   { ref, from?, files: { '/path': 文字列 | Uint8Array | URL }, servers?: { 3000: '/app/server.js' } }
 */
export async function buildImage(store, { ref, from, files = {}, servers = {}, builtin }) {
  const base = from ? await store.getImage(from) : { layers: [], servers: {} };
  if (!base) throw new ContainerError('ENOIMAGE', `イメージがありません: ${from}`);
  const items = new Map();
  const mtime = Date.now();
  for (const [name, source] of Object.entries(files)) {
    const path = normalizePath(name);
    for (let dir = parentOf(path); dir !== '/'; dir = parentOf(dir)) {
      items.set(dir, { entry: { path: dir, type: 'dir', mtime } });
    }
    items.set(path, { entry: { path, type: 'file', mtime }, body: await loadFile(source) });
  }
  const layer = await saveLayer(store, [...items.values()]);
  return saveImage(store, ref, {
    layers: [...base.layers, layer],
    servers: { ...base.servers, ...servers },
    env: base.env,
    workdir: base.workdir,
    history: [...base.history ?? [], {
      instruction: `（${Object.keys(files).length}個のファイルを追加）`, layer, size: layerSize([...items.values()]),
    }],
    builtin,
  });
}

/** 書き込み層を新しいレイヤーとして固め、イメージにする。本体のハッシュ化はここで初めて行う。 */
export async function commitContainer(store, container, ref) {
  const snapshot = await store.snapshotUpper(container.id);
  const layers = [...container.layers];
  const history = [...(await store.getImage(container.image))?.history ?? []];
  if (snapshot.length) {
    const layer = await saveLayer(store, snapshot);
    layers.push(layer);
    history.push({ instruction: `（${container.name} を commit）`, layer, size: layerSize(snapshot) });
  }
  const { servers, env, workdir } = container;
  return saveImage(store, ref, { layers, servers, env, workdir: workdir === '/' ? undefined : workdir, history });
}
