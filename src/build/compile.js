// TypeScriptとJSXを、ブラウザで動くJavaScriptに変換する。型のチェックはしない。
import { ContainerError } from '../core/errors.js';

const TRANSFORMS = {
  ts: ['typescript'],
  mts: ['typescript'],
  tsx: ['typescript', 'jsx'],
  jsx: ['jsx'],
};
const extensionOf = (path) => path.split('.').at(-1);

/** import できるソースか。型だけの .d.ts は除く。 */
export const isModule = (path) => /\.(m?[jt]s|[jt]sx)$/.test(path) && !/\.d\.m?ts$/.test(path);

let loading;
// 使わない人に読み込ませないよう、必要になってから読む
const loadSucrase = () => (loading ??= import('../../vendor/sucrase/sucrase.js')
  .catch((error) => { loading = undefined; throw error; }));

/** tsconfig.json の jsxImportSource。コメントを書けるJSONなので、必要な値だけを拾う。 */
export const jsxSourceIn = (tsconfig = '') => (
  /^[^/\n]*"jsxImportSource"\s*:\s*"([\w@./-]+)"/m.exec(tsconfig)?.[1]);

/** 変換しても行番号は変わらない。 */
export async function compile(path, source, { jsxImportSource = 'react' } = {}) {
  const transforms = TRANSFORMS[extensionOf(path)];
  if (!transforms) return source;
  const { transform } = await loadSucrase();
  const pragma = /^\s*\/\*\*?\s*@jsxImportSource\s+([\w@./-]+)/m.exec(source)?.[1];
  try {
    return transform(source, {
      transforms,
      jsxRuntime: 'automatic',
      jsxImportSource: pragma ?? jsxImportSource,
      production: true,
      disableESTransforms: true,
    }).code;
  } catch (error) {
    const { line, column } = error.loc ?? {};
    const reason = error.message.replace(/^Error transforming [^:]*: /, '').replace(/ \(\d+:\d+\)$/, '');
    throw new ContainerError('ESYNTAX', `${path}${line ? `:${line}:${column}` : ''} ${reason}`);
  }
}
