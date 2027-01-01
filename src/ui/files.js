import { ContainerError } from '../core/errors.js';

/** ブラウザのダウンロードとして保存する。 */
export function downloadFile(name, bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/x-tar' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** ファイルを1つ選んでもらう。 @returns {Promise<File | undefined>} やめたら undefined */
export async function pickFile() {
  if (!globalThis.showOpenFilePicker) {
    throw new ContainerError('ENOSYS', 'このブラウザはファイルの読み込みに対応していません。PC版のChromeかEdgeを使ってください');
  }
  try {
    const [handle] = await showOpenFilePicker();
    return await handle.getFile();
  } catch (error) {
    if (error.name === 'AbortError') return undefined;
    throw error;
  }
}
