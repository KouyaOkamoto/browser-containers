import { ContainerError } from '../core/errors.js';
import { stampOf } from './scan.js';

/** 手元のフォルダーへの書き込み。パスはフォルダーからの相対。 */
export class LocalFolder {
  #handle;
  #readStamps;
  #written = new Map(); // このタブで書いたものの目印。監視に反映されるまでの間に使う

  /** @param readStamps 最後にコンテナへ写したときの目印 { パス: 目印 } を返す関数 */
  constructor(handle, readStamps) {
    this.#handle = handle;
    this.#readStamps = readStamps;
  }

  async #directory(parts, options) {
    let directory = this.#handle;
    for (const part of parts) directory = await directory.getDirectoryHandle(part, options);
    return directory;
  }

  async #file(path) {
    const parts = path.split('/');
    const name = parts.pop();
    try {
      return await (await (await this.#directory(parts)).getFileHandle(name)).getFile();
    } catch (error) {
      if (error.name === 'NotFoundError') return undefined;
      throw error;
    }
  }

  /** コンテナに写した後で、手元が変わっていないか確かめる。気づかずに上書きするのを防ぐ。 */
  async assertUnchanged(paths) {
    const stamps = await this.#readStamps();
    for (const path of paths) {
      const file = await this.#file(path);
      const stamp = file && stampOf(file);
      if (stamp !== stamps[path] && stamp !== this.#written.get(path)) {
        throw new ContainerError('ECONFLICT', `手元の ${path} が、別の場所で変更されています。最新の内容を確かめてから、やり直してください`);
      }
    }
  }

  async write(path, bytes) {
    const parts = path.split('/');
    const name = parts.pop();
    const handle = await (await this.#directory(parts, { create: true })).getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(bytes);
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
    this.#written.set(path, stampOf(await handle.getFile()));
  }

  async remove(path) {
    const parts = path.split('/');
    const name = parts.pop();
    try {
      await (await this.#directory(parts)).removeEntry(name);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    this.#written.delete(path);
  }

  /** 空になったディレクトリを消す。取り込んでいないファイル（.env など）が残っていれば消さない。 */
  async removeEmpty(path) {
    const parts = path.split('/');
    const name = parts.pop();
    try {
      const parent = await this.#directory(parts);
      const directory = await parent.getDirectoryHandle(name);
      for await (const [child, handle] of directory.entries()) {
        if (handle.kind === 'directory') await this.removeEmpty(`${path}/${child}`);
      }
      await parent.removeEntry(name);
    } catch (error) {
      if (!['NotFoundError', 'InvalidModificationError', 'TypeMismatchError'].includes(error.name)) throw error;
    }
  }
}
