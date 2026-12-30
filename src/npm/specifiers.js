import { parse } from '../../vendor/es-module-lexer/lexer.js';

const PACKAGE = /^((?:@[a-z0-9~-][\w.~-]*\/)?[a-z0-9~-][\w.~-]*)(?:\/(.+))?$/i;

/** 'hono/cors' → { name: 'hono', subpath: 'cors' }。パッケージの指定でなければ undefined。 */
export function parsePackage(specifier) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return undefined; // https: や node:
  const match = PACKAGE.exec(specifier);
  if (!match || match[2]?.split('/').some((part) => part === '' || part === '.' || part === '..')) return undefined;
  return { name: match[1], subpath: match[2] ?? '' };
}

/** 文字列で書かれた import 先を { start, end, specifier } で返す。 */
function importsOf(source) {
  return parse(source)[0].flatMap(({ type, specifier, start, end }) => {
    if (type === 'import-meta' || !specifier) return [];
    // import('a') の範囲は引用符を含み、import 'a' の範囲は含まない
    if (/^['"`]/.test(source[start])) { start++; end--; }
    // 式で組み立てる import() は、行き先が決まらないので対象にしない
    return source.slice(start, end) === specifier ? [{ start, end, specifier }] : [];
  });
}

/** import 先を置き換える。replace が undefined を返したものはそのまま残す。 */
export function rewriteImports(source, replace) {
  let output = '';
  let position = 0;
  for (const { start, end, specifier } of importsOf(source)) {
    const replacement = replace(specifier);
    if (replacement === undefined) continue;
    output += source.slice(position, start) + replacement;
    position = end;
  }
  return output + source.slice(position);
}

const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

/** JSかHTMLのファイルが import しているパッケージの指定を返す。 */
export function packagesIn(path, text) {
  const sources = path.endsWith('.html')
    ? [...text.matchAll(INLINE_SCRIPT)].filter(([, attributes]) => /type\s*=\s*["']?module/i.test(attributes)).map(([, , code]) => code)
    : [text];
  return sources.flatMap((source) => {
    try {
      return importsOf(source).map(({ specifier }) => specifier).filter(parsePackage);
    } catch {
      return []; // 構文の誤りは、サーバーの起動時かブラウザが知らせる
    }
  });
}

/** from のあるディレクトリから見た、to の相対パス。どちらも同じ基点からのパス。 */
export function relativePath(from, to) {
  const base = from.split('/').slice(0, -1);
  const target = to.split('/');
  let common = 0;
  while (common < base.length && base[common] === target[common]) common++;
  const up = '../'.repeat(base.length - common);
  return (up || './') + target.slice(common).join('/');
}
