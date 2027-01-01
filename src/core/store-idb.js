import { ContainerError } from './errors.js';

const VERSION = 2;

const asPromise = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** MemoryStoreと同じインターフェースのIndexedDB実装。 */
export class IdbStore {
  #db;

  static async open(name = 'browser-containers') {
    const request = indexedDB.open(name, VERSION);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      db.createObjectStore('volumes', { keyPath: 'name' });
      if (oldVersion === 1) return;
      db.createObjectStore('blobs');
      db.createObjectStore('layers', { keyPath: 'id' });
      db.createObjectStore('images', { keyPath: 'ref' });
      db.createObjectStore('containers', { keyPath: 'id' }).createIndex('name', 'name', { unique: true });
      // 表と本体を分け、起動時に本体まで読み込まずに済ませる
      db.createObjectStore('upper');
      db.createObjectStore('upperBodies');
    };
    const store = new IdbStore();
    store.#db = await asPromise(request);
    store.#db.onversionchange = () => store.#db.close();
    return store;
  }

  close() { this.#db.close(); }

  #read(name, query) {
    return asPromise(query(this.#db.transaction(name).objectStore(name)));
  }

  /** トランザクションが完了して初めて解決する。 */
  #write(names, body) {
    return new Promise((resolve, reject) => {
      const tx = this.#db.transaction(names, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      body(tx);
    });
  }

  static #range(containerId) {
    // 配列はどの文字列よりも後に並ぶので、このコンテナのキーすべてを含む範囲になる
    return IDBKeyRange.bound([containerId], [containerId, []]);
  }

  getBlob(hash) { return this.#read('blobs', (s) => s.get(hash)); }
  getLayer(id) { return this.#read('layers', (s) => s.get(id)); }
  putLayer(layer, blobs) {
    return this.#write(['blobs', 'layers'], (tx) => {
      // キーが内容のハッシュなので、上書きしても中身は変わらない
      for (const [hash, body] of blobs) tx.objectStore('blobs').put(body, hash);
      tx.objectStore('layers').put(layer);
    });
  }

  getImage(ref) { return this.#read('images', (s) => s.get(ref)); }
  putImage(image) { return this.#write(['images'], (tx) => tx.objectStore('images').put(image)); }
  deleteImage(ref) { return this.#write(['images'], (tx) => tx.objectStore('images').delete(ref)); }
  /** どのイメージとコンテナからも使われていないレイヤーと、その本体を消す。 @returns 消したレイヤーのID */
  async collectGarbage() {
    const removed = [];
    const tx = this.#db.transaction(['images', 'containers', 'layers', 'blobs'], 'readwrite');
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    const [images, containers, layers, blobs] = await Promise.all([
      asPromise(tx.objectStore('images').getAll()), asPromise(tx.objectStore('containers').getAll()),
      asPromise(tx.objectStore('layers').getAll()), asPromise(tx.objectStore('blobs').getAllKeys()),
    ]);
    const used = new Set([...images, ...containers].flatMap((c) => c.layers));
    const hashes = new Set();
    for (const { id, entries } of layers) {
      if (used.has(id)) for (const { hash } of entries) hashes.add(hash);
      else {
        tx.objectStore('layers').delete(id);
        removed.push(id);
      }
    }
    for (const hash of blobs) if (!hashes.has(hash)) tx.objectStore('blobs').delete(hash);
    await done;
    return removed;
  }
  listImages() { return this.#read('images', (s) => s.getAll()); }

  async addContainer(container) {
    try {
      await this.#write(['containers', 'volumes'], (tx) => {
        tx.objectStore('containers').add(container);
        for (const { volume } of container.mounts ?? []) {
          IdbStore.#addVolume(tx, { name: volume, created: container.created });
        }
      });
    } catch (error) {
      if (error?.name !== 'ConstraintError') throw error;
      throw new ContainerError('EEXIST', `同じ名前のコンテナがあります: ${container.name}`);
    }
  }
  getContainer(id) { return this.#read('containers', (s) => s.get(id)); }
  findContainer(name) { return this.#read('containers', (s) => s.index('name').get(name)); }
  listContainers() { return this.#read('containers', (s) => s.getAll()); }
  deleteContainer(id) {
    return this.#write(['containers', 'upper', 'upperBodies'], (tx) => {
      tx.objectStore('containers').delete(id);
      tx.objectStore('upper').delete(IdbStore.#range(id));
      tx.objectStore('upperBodies').delete(IdbStore.#range(id));
    });
  }

  static #addVolume(tx, volume) {
    const volumes = tx.objectStore('volumes');
    volumes.get(volume.name).onsuccess = ({ target }) => { if (!target.result) volumes.put(volume); };
  }
  addVolume(volume) { return this.#write(['volumes'], (tx) => IdbStore.#addVolume(tx, volume)); }
  listVolumes() { return this.#read('volumes', (s) => s.getAll()); }
  /** 確認と削除を1つのトランザクションで行うので、間にコンテナが作られることはない。 */
  async deleteVolume(name, id) {
    let users = [];
    await this.#write(['containers', 'volumes', 'upper', 'upperBodies'], (tx) => {
      tx.objectStore('containers').getAll().onsuccess = ({ target }) => {
        users = target.result.filter((c) => c.mounts?.some((m) => m.volume === name)).map((c) => c.name);
        if (users.length) return;
        tx.objectStore('volumes').delete(name);
        tx.objectStore('upper').delete(IdbStore.#range(id));
        tx.objectStore('upperBodies').delete(IdbStore.#range(id));
      };
    });
    return users;
  }

  listUpper(containerId) {
    return this.#read('upper', (s) => s.getAll(IdbStore.#range(containerId)));
  }
  getUpperBody(containerId, path) {
    return this.#read('upperBodies', (s) => s.get([containerId, path]));
  }
  async snapshotUpper(containerId) {
    const range = IdbStore.#range(containerId);
    const tx = this.#db.transaction(['upper', 'upperBodies']);
    const [entries, keys, bodies] = await Promise.all([
      asPromise(tx.objectStore('upper').getAll(range)),
      asPromise(tx.objectStore('upperBodies').getAllKeys(range)),
      asPromise(tx.objectStore('upperBodies').getAll(range)),
    ]);
    const byPath = new Map(keys.map(([, path], i) => [path, bodies[i]]));
    return entries.map((entry) => ({ entry, body: byPath.get(entry.path) }));
  }
  updateUpper(containerId, changes) {
    return this.#write(['upper', 'upperBodies'], (tx) => {
      const upper = tx.objectStore('upper');
      const bodies = tx.objectStore('upperBodies');
      for (const { path, entry, body } of changes) {
        const key = [containerId, path];
        if (entry) upper.put(entry, key);
        else upper.delete(key);
        if (body) bodies.put(body, key);
        else bodies.delete(key);
      }
    });
  }
}
