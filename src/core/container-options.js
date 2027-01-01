import { ContainerError } from './errors.js';
import { normalizePath } from './overlay-fs.js';

const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** イメージの名前を確かめる。:latest は、付けても付けなくても同じ。 */
export function normalizeRef(name) {
  const ref = String(name).replace(/:latest$/, '');
  if (!/^[a-z0-9][a-z0-9_.\/-]*(:[\w.-]+)?$/.test(ref)) {
    throw new ContainerError('EINVAL', `イメージの名前に使えるのは英小文字、数字、_ . - / と、:タグ です: ${name}`);
  }
  return ref;
}

export function assertVolumeName(name) {
  if (typeof name !== 'string' || !VOLUME_NAME.test(name)) {
    throw new ContainerError('EINVAL', `ボリュームの名前に使えるのは英数字、_ . - です: ${name}`);
  }
}

/** 'users:/data:ro' を { volume, path, readonly } にする。 */
export function parseMount(text) {
  const [volume, path, mode, ...extra] = String(text).split(':');
  if (/^[./~]/.test(volume) && path) {
    throw new ContainerError('EINVAL', `手元のフォルダーは -v では渡せません。open で読み込んでください: ${text}`);
  }
  if (!path?.startsWith('/') || extra.length || !['ro', 'rw', undefined].includes(mode)) {
    throw new ContainerError('EINVAL', `ボリュームは 名前:/パス か 名前:/パス:ro の形で書いてください: ${text}`);
  }
  assertVolumeName(volume);
  const target = normalizePath(path);
  if (target === '/') throw new ContainerError('EINVAL', 'ボリュームを / には置けません');
  return { volume, path: target, readonly: mode === 'ro' };
}

/** @param texts 'users:/data' の一覧。親のディレクトリが先に来る順で返す */
export function parseMounts(texts) {
  const mounts = texts.map(parseMount).sort((a, b) => (a.path < b.path ? -1 : 1));
  const repeated = mounts.find(({ path }, i) => path === mounts[i - 1]?.path);
  if (repeated) throw new ContainerError('EINVAL', `同じ場所に2つのボリュームは置けません: ${repeated.path}`);
  return mounts;
}

/** @param entries [[名前, 値]] */
export function parseEnv(entries) {
  return Object.fromEntries(entries.map(([name, value]) => {
    if (!ENV_NAME.test(name)) throw new ContainerError('EINVAL', `環境変数の名前に使えるのは英数字と _ です: ${name}`);
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      throw new ContainerError('EINVAL', `環境変数は 名前=値 の形で書いてください: ${name}`);
    }
    return [name, String(value)];
  }));
}
