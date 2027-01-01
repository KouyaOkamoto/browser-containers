import { ContainerError } from '../core/errors.js';

/** イメージの中の、どの版のJavaを使うかを書いたファイル。 */
export const RUNTIME_FILE = '/usr/lib/java/runtime.json';

/** イメージが使う版を読む。 @param fs { exists, readFile } @returns Javaのイメージでなければ undefined */
export async function readRuntime(fs) {
  if (!await fs.exists(RUNTIME_FILE)) return undefined;
  const { java, cheerpj } = JSON.parse(await fs.readFile(RUNTIME_FILE, 'utf-8'));
  // 受け取ったイメージの値も、取得先のURLに入る
  if (!/^\d+\.\d+$/.test(cheerpj) || !/^\d+$/.test(java)) {
    throw new ContainerError('EINVAL', `${RUNTIME_FILE} の版が正しくありません: ${java}、${cheerpj}`);
  }
  return { java, cheerpj };
}

/** ソースのファイル（/app/Main.java）はそのまま、/app/com/x/Main.class はクラス名に直す。 */
export function targetOf(entry, workdir) {
  const path = entry.slice(workdir === '/' ? 1 : workdir.length + 1);
  return path.endsWith('.class') ? path.slice(0, -'.class'.length).replaceAll('/', '.') : path;
}
