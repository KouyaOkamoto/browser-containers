/** Workerの中から、コンテナのファイルをメッセージで操作する。 */
export class WorkerFs {
  #nextId = 0;
  #pending = new Map();

  /** @param args 結果は settle() に届く */
  call(method, ...args) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      this.#pending.set(id, { resolve, reject });
      postMessage({ type: 'fs', id, method, args });
    });
  }

  settle({ id, value, error }) {
    const { resolve, reject } = this.#pending.get(id);
    this.#pending.delete(id);
    if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
    else resolve(value);
  }
}
