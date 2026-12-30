import { parentOf } from '../core/overlay-fs.js';

const join = (root, path) => (root === '/' ? `/${path}` : `${root}/${path}`);

/** 実行中のコンテナの中のプロジェクト。 */
export function containerProject(engine, id, root) {
  const fs = (method, path, ...args) => engine.fs(id, method, join(root, path), ...args);
  return {
    list: async () => (await engine.fs(id, 'listFiles', root)).map((path) => path.slice(join(root, '').length)),
    read: async (path) => (await fs('exists', path) ? fs('readFile', path, 'utf-8') : undefined),
    async write(path, text) {
      await engine.fs(id, 'mkdir', parentOf(join(root, path)), { recursive: true });
      await fs('writeFile', path, text);
    },
    async remove(path) {
      if (await fs('exists', path)) await fs('rm', path, { recursive: true });
    },
  };
}

/** イメージにする前のプロジェクト。@param contents { 絶対パス: Uint8Array | 文字列 } */
export function draftProject(contents, root) {
  const prefix = join(root, '');
  return {
    list: async () => Object.keys(contents).filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)),
    async read(path) {
      const body = contents[prefix + path];
      return body instanceof Uint8Array ? new TextDecoder().decode(body) : body;
    },
    async write(path, text) { contents[prefix + path] = text; },
    async remove(path) {
      for (const key of Object.keys(contents)) {
        if (key === prefix + path || key.startsWith(`${prefix}${path}/`)) delete contents[key];
      }
    },
  };
}
