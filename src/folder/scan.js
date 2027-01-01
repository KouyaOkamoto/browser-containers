import { ContainerError } from '../core/errors.js';

const MAX_FILES = 2000;
const MAX_BYTES = 50 * 1024 * 1024;

/** .env のような秘密を含みうるものや、数の多いものは取り込まない。 */
export const isIgnored = (name) => name.startsWith('.') || ['node_modules', '__pycache__', 'venv'].includes(name);

/** フォルダーの中のファイルを Map(相対パス → File) で返す。 */
export async function scanFolder(directory) {
  const files = new Map();
  let bytes = 0;
  async function walk(handle, prefix) {
    for await (const [name, child] of handle.entries()) {
      if (isIgnored(name)) continue;
      const path = prefix + name;
      if (child.kind === 'directory') {
        await walk(child, `${path}/`);
        continue;
      }
      const file = await child.getFile();
      files.set(path, file);
      bytes += file.size;
      if (files.size > MAX_FILES || bytes > MAX_BYTES) {
        throw new ContainerError('E2BIG',
          `フォルダーが大きすぎます（上限は${MAX_FILES}ファイル、${MAX_BYTES / 1024 / 1024}MB）。もっと小さなフォルダーを選んでください`);
      }
    }
  }
  await walk(directory, '');
  return files;
}

export const readBytes = async (file) => new Uint8Array(await file.arrayBuffer());

export const sameBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** 変更の検出に使う目印。 */
export const stampOf = (file) => `${file.lastModified}:${file.size}`;

/** 前回の目印と比べる。@param stamps { 相対パス: 目印 } */
export function diffFiles(stamps, files) {
  return {
    changed: [...files].filter(([path, file]) => stamps[path] !== stampOf(file)).map(([path]) => path),
    removed: Object.keys(stamps).filter((path) => !files.has(path)),
  };
}
