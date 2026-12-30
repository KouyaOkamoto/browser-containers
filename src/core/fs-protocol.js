import { ContainerError } from './errors.js';

/** WorkerやほかのタブからOverlayFSを呼ぶときに使えるメソッド。 */
export const FS_METHODS = Object.freeze([
  'readFile', 'writeFile', 'appendFile', 'mkdir', 'rm', 'readdir', 'stat', 'exists', 'listFiles',
]);

/** 呼び出しを実行し、postMessageで運べる { value } か { error } にして返す。 */
export async function callFs(fs, method, args) {
  try {
    if (!FS_METHODS.includes(method)) throw new ContainerError('ENOSYS', `使えない操作です: ${method}`);
    return { value: await fs[method](...args) };
  } catch (error) {
    return { error: { code: error.code ?? 'EIO', message: error.message } };
  }
}

/** callFs の結果を、値かエラーに戻す。 */
export function unwrap({ value, error }) {
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  return value;
}
