const asPromise = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/**
 * コンテナと手元のフォルダーの対応: { id: コンテナID, handle, stamps, writeConfirmed? }
 * writeConfirmed は、エディターから手元を変更するときの確認を省いてよいか。
 * Composeのプロジェクトとフォルダーの対応: { id: プロジェクト名, handle }
 * build で作るイメージとフォルダーの対応: { id: イメージ名, handle }
 * フォルダーのハンドルはIndexedDBにしか保存できない。基盤の保存層とは役割が違うので、DBを分ける。
 */
export class LinkStore {
  #db;
  #name;

  /** @param name 'links' | 'projects' | 'builds' */
  static async open(name = 'links') {
    const request = indexedDB.open('browser-containers-folders', 3);
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion < 1) request.result.createObjectStore('links', { keyPath: 'id' });
      if (oldVersion < 2) request.result.createObjectStore('projects', { keyPath: 'id' });
      request.result.createObjectStore('builds', { keyPath: 'id' });
    };
    const store = new LinkStore();
    store.#name = name;
    store.#db = await asPromise(request);
    store.#db.onversionchange = () => store.#db.close();
    return store;
  }

  #links(mode) { return this.#db.transaction(this.#name, mode).objectStore(this.#name); }
  list() { return asPromise(this.#links('readonly').getAll()); }
  get(id) { return asPromise(this.#links('readonly').get(id)); }
  put(link) { return asPromise(this.#links('readwrite').put(link)); }
  /** 一部だけを書き換える。別のタブが同時にほかの項目を変えても消さない。 */
  async update(id, changes) {
    const links = this.#links('readwrite');
    const link = await asPromise(links.get(id));
    if (link) await asPromise(links.put({ ...link, ...changes }));
  }

  delete(id) { return asPromise(this.#links('readwrite').delete(id)); }
}
