import { ContainerError } from './errors.js';

/**
 * 保存層のインターフェースと、そのメモリ実装（単体テスト用）。
 * 保存先を差し替えるときは、これと同じメソッドを実装する。
 */
export class MemoryStore {
  #blobs = new Map();
  #layers = new Map();
  #images = new Map();
  #containers = new Map();
  #volumes = new Map();
  #upper = new Map(); // containerId → Map(path → { entry, body })

  async getBlob(hash) { return this.#blobs.get(hash)?.slice(); }
  async getLayer(id) { return structuredClone(this.#layers.get(id)); }
  /** blobs: Map(hash → Uint8Array)。同じ内容は1つだけ持つ。 */
  async putLayer(layer, blobs) {
    for (const [hash, body] of blobs) if (!this.#blobs.has(hash)) this.#blobs.set(hash, body.slice());
    if (!this.#layers.has(layer.id)) this.#layers.set(layer.id, structuredClone(layer));
  }

  async getImage(ref) { return structuredClone(this.#images.get(ref)); }
  async putImage(image) { this.#images.set(image.ref, structuredClone(image)); }
  async deleteImage(ref) { this.#images.delete(ref); }
  /** どのイメージとコンテナからも使われていないレイヤーと、その本体を消す。 @returns 消したレイヤーのID */
  async collectGarbage() {
    const used = new Set([...this.#images.values(), ...this.#containers.values()].flatMap((c) => c.layers ?? []));
    const removed = [...this.#layers.keys()].filter((id) => !used.has(id));
    for (const id of removed) this.#layers.delete(id);
    const hashes = new Set([...this.#layers.values()].flatMap((layer) => layer.entries.map((e) => e.hash)));
    for (const hash of this.#blobs.keys()) if (!hashes.has(hash)) this.#blobs.delete(hash);
    return removed;
  }
  async listImages() { return structuredClone([...this.#images.values()]); }

  /** 使うボリュームがなければ、一緒に作る。 */
  async addContainer(container) {
    if (await this.findContainer(container.name)) {
      throw new ContainerError('EEXIST', `同じ名前のコンテナがあります: ${container.name}`);
    }
    this.#containers.set(container.id, structuredClone(container));
    for (const { volume } of container.mounts ?? []) await this.addVolume({ name: volume, created: container.created });
  }
  async getContainer(id) { return structuredClone(this.#containers.get(id)); }
  async findContainer(name) {
    return structuredClone([...this.#containers.values()].find((c) => c.name === name));
  }
  async listContainers() { return structuredClone([...this.#containers.values()]); }
  /** コンテナの情報と書き込み層をまとめて消す。ボリュームは残る。 */
  async deleteContainer(id) {
    this.#containers.delete(id);
    this.#upper.delete(id);
  }

  /** すでにあれば、何もしない。 */
  async addVolume(volume) {
    if (!this.#volumes.has(volume.name)) this.#volumes.set(volume.name, structuredClone(volume));
  }
  async listVolumes() { return structuredClone([...this.#volumes.values()]); }
  /** 使っているコンテナ（停止中も含む）があれば消さず、その名前を返す。 @param id 中身の保存に使っているID */
  async deleteVolume(name, id) {
    const users = [...this.#containers.values()].filter((c) => c.mounts?.some((m) => m.volume === name)).map((c) => c.name);
    if (users.length) return users;
    this.#volumes.delete(name);
    this.#upper.delete(id);
    return [];
  }

  async listUpper(containerId) {
    return [...(this.#upper.get(containerId)?.values() ?? [])].map(({ entry }) => ({ ...entry }));
  }
  async getUpperBody(containerId, path) {
    return this.#upper.get(containerId)?.get(path)?.body?.slice();
  }
  /** commit用。ある一時点の書き込み層を本体ごと返す。 */
  async snapshotUpper(containerId) {
    return [...(this.#upper.get(containerId)?.values() ?? [])]
      .map(({ entry, body }) => ({ entry: { ...entry }, body: body?.slice() }));
  }
  /** changes: [{ path, entry?, body? }]。entryがなければ削除。全部成功か全部失敗のどちらか。 */
  async updateUpper(containerId, changes) {
    if (!this.#upper.has(containerId)) this.#upper.set(containerId, new Map());
    const table = this.#upper.get(containerId);
    for (const { path, entry, body } of changes) {
      if (entry) table.set(path, { entry: { ...entry }, body: body?.slice() });
      else table.delete(path);
    }
  }
}
