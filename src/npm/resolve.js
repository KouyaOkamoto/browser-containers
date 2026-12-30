import { parentOf } from '../core/overlay-fs.js';
import { INDEX, MODULES } from './packages.js';
import { relativePath, rewriteImports } from './specifiers.js';

/**
 * サーバーのソースの `import 'hono'` を、node_modules の中のファイルを指すように書き換える。
 * Web Workerでは import map を使えないため。Node.jsと同じく、近い node_modules から順に探す。
 */
export async function resolvePackages(fs, path, body) {
  // 取得したパッケージは、保存するときに書き換えてある
  if (path.endsWith('.json') || path.includes(`/${MODULES}/`)) return body;
  const indexes = [];
  for (let dir = parentOf(path); ; dir = parentOf(dir)) {
    const base = dir === '/' ? '' : dir;
    if (await fs.exists(`${base}/${INDEX}`)) {
      indexes.push({ base, imports: JSON.parse(await fs.readFile(`${base}/${INDEX}`, 'utf-8')).imports });
    }
    if (dir === '/') break;
  }
  if (!indexes.length) return body;
  try {
    return new TextEncoder().encode(rewriteImports(new TextDecoder().decode(body), (specifier) => {
      const found = indexes.find(({ imports }) => Object.hasOwn(imports, specifier));
      return found && relativePath(path, `${found.base}/${MODULES}/${found.imports[specifier]}`);
    }));
  } catch {
    return body; // 構文の誤りは、そのまま渡してブラウザに報告させる
  }
}
