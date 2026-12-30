import { normalizePath, parentOf } from '../core/overlay-fs.js';
import { INDEX, MODULES } from '../npm/packages.js';
import { importsIn, relativePath, rewriteImports } from '../npm/specifiers.js';
import { compile, jsxSourceIn } from './compile.js';

/** 今いるディレクトリから / までを順に返す。 */
function* ancestors(path) {
  for (let dir = parentOf(path); ; dir = parentOf(dir)) {
    yield dir === '/' ? '' : dir;
    if (dir === '/') return;
  }
}

const isFile = async (fs, path) => await fs.exists(path) && (await fs.stat(path)).type === 'file';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs'];
/** './App' や './App.js' が指す、実際のファイルを探す。TypeScriptでは、App.ts を './App.js' とも書く。 */
async function findFile(fs, path) {
  if (await isFile(fs, path)) return path;
  const candidates = EXTENSIONS.map((extension) => path + extension);
  const [, stem, x] = /^(.+)\.js(x?)$/.exec(path) ?? [];
  if (stem) candidates.unshift(...(x ? [`${stem}.tsx`] : [`${stem}.ts`, `${stem}.tsx`]));
  candidates.push(...EXTENSIONS.map((extension) => `${path}/index${extension}`));
  for (const candidate of candidates) if (await isFile(fs, candidate)) return candidate;
  return undefined;
}

/**
 * コンテナの中のソースを、ブラウザがそのまま import できるJavaScriptにして返す。
 * @param fs ファイルの読み取り { exists, stat, readFile }
 * @param forPage 画面用。パッケージの名前はimport mapに任せ、CSSや画像の import に ?import を付ける
 */
export async function loadModule(fs, path, { forPage = false } = {}) {
  let source = await fs.readFile(path, 'utf-8');
  // 取得したパッケージは、保存するときに書き換えてある
  if (path.includes(`/${MODULES}/`)) return source;

  const indexes = [];
  let tsconfig;
  for (const base of ancestors(path)) {
    if (!forPage && await fs.exists(`${base}/${INDEX}`)) {
      indexes.push({ base, imports: JSON.parse(await fs.readFile(`${base}/${INDEX}`, 'utf-8')).imports });
    }
    if (tsconfig === undefined && await fs.exists(`${base}/tsconfig.json`)) {
      tsconfig = await fs.readFile(`${base}/tsconfig.json`, 'utf-8');
    }
  }
  source = await compile(path, source, { jsxImportSource: jsxSourceIn(tsconfig) });

  const targets = new Map();
  for (const specifier of importsIn(source)) {
    if (/^\.\.?\//.test(specifier)) {
      const target = await findFile(fs, normalizePath(`${parentOf(path)}/${specifier}`));
      if (!target) continue; // 見つからないことは、ブラウザに報告させる
      const isAsset = forPage && /\.(css|svg|png|jpe?g|gif|webp|ico|woff2|mp3|mp4)$/i.test(target);
      targets.set(specifier, relativePath(path, target) + (isAsset ? '?import' : ''));
    } else {
      const found = indexes.find(({ imports }) => Object.hasOwn(imports, specifier));
      if (found) targets.set(specifier, relativePath(path, `${found.base}/${MODULES}/${found.imports[specifier]}`));
    }
  }
  return targets.size ? rewriteImports(source, (specifier) => targets.get(specifier)) : source;
}
