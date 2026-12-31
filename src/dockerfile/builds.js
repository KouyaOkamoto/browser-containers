import { ContainerError } from '../core/errors.js';
import { pickFolder } from '../folder/folders.js';
import { LinkStore } from '../folder/link-store.js';
import { scanFolder } from '../folder/scan.js';

/** build コマンド。イメージの名前とフォルダーの対応を覚え、2回目からは選び直さずに済むようにする。 */
export class Builds {
  #engine;
  #notify;
  #store;

  static async create({ engine, notify }) {
    const builds = new Builds();
    builds.#engine = engine;
    builds.#notify = notify;
    builds.#store = await LinkStore.open('builds');
    return builds;
  }

  async build(ref, { noCache }) {
    let handle = (await this.#store.get(ref))?.handle;
    if (handle) {
      if (await handle.requestPermission({ mode: 'read' }) !== 'granted') {
        throw new ContainerError('EACCES', 'フォルダーを読む許可がありません');
      }
    } else {
      handle = await pickFolder();
      if (!handle) return 'キャンセルしました';
    }
    let files;
    try {
      files = await scanFolder(handle);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
      await this.#store.delete(ref);
      throw new ContainerError('ENOENT', `${handle.name} のフォルダーが見つかりません。もう一度 build すると選び直せます`);
    }
    // 失敗しても、直してすぐやり直せるように先に覚える
    if (files.has('Dockerfile')) await this.#store.put({ id: ref, handle });
    const image = await this.#engine.buildDockerfile({ ref, files, noCache, onStep: (text) => this.#notify(text) });
    return `${image.ref} を作りました（${handle.name} フォルダー、レイヤー${image.layers.length}枚）。run ${image.ref} で動きます`;
  }

  forget(ref) { return this.#store.delete(ref); }
}
