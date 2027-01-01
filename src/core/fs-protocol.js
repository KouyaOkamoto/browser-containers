import { ContainerError } from './errors.js';

/** WorkerやほかのタブからOverlayFSを呼ぶときに使えるメソッド。 */
export const FS_METHODS = Object.freeze([
  'readFile', 'writeFile', 'appendFile', 'mkdir', 'rm', 'readdir', 'stat', 'exists', 'listFiles',
]);

/**
 * ディレクトリの中身を、まとめて読む。実行環境のメモリに写すときに使う。
 * @param ignored 読まないディレクトリ
 * @param isListOnly 中身を読まず、一覧だけを返す
 * @returns {Promise<{ path, type: 'file' | 'dir', body?: Uint8Array }[]>} 親が先に来る順
 */
async function readTree(fs, root, { ignored = [], isListOnly = false } = {}) {
  const prefix = root === '/' ? '/' : `${root}/`;
  const entries = (await fs.inspect()).filter(({ path, type }) => type !== 'whiteout' && path.startsWith(prefix)
    && !ignored.some((directory) => path === directory || path.startsWith(`${directory}/`)));
  return Promise.all(entries.map(async ({ path, type }) => (
    type === 'file' && !isListOnly ? { path, type, body: await fs.readFile(path) } : { path, type })));
}

/** @param fs OverlayFS か MountedFS */
export async function invokeFs(fs, method, args) {
  if (method === 'readTree') return readTree(fs, ...args);
  if (!FS_METHODS.includes(method)) throw new ContainerError('ENOSYS', `使えない操作です: ${method}`);
  return fs[method](...args);
}

/** 呼び出しを実行し、postMessageで運べる { value } か { error } にして返す。 */
export async function callFs(fs, method, args) {
  try {
    return { value: await invokeFs(fs, method, args) };
  } catch (error) {
    return { error: { code: error.code ?? 'EIO', message: error.message } };
  }
}

/** callFs の結果を、値かエラーに戻す。 */
export function unwrap({ value, error }) {
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  return value;
}
