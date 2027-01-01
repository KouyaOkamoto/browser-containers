/** 言語ごとの、付属のイメージと、ポートが書かれていないときに使う番号。 */
const LANGUAGES = {
  javascript: { image: 'base', port: '3000' },
  python: { image: 'python', port: '8000' },
  java: { image: 'java', port: '8080' },
  wasm: { image: 'base', port: '8080' }, // 実行環境が要らないので、専用のイメージはない
};

/** サーバーのファイル名から、言語を決める。 */
export function languageOf(entry) {
  const name = entry.endsWith('.py') ? 'python' : /\.(java|class)$/.test(entry) ? 'java' : entry.endsWith('.wasm') ? 'wasm' : 'javascript';
  return { name, ...LANGUAGES[name] };
}
