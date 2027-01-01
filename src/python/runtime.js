import { ContainerError } from '../core/errors.js';
import { withLock } from '../core/locks.js';

/** イメージの中の、Pythonの置き場所。どの版を使うかと、入れたパッケージが入る。 */
export const PYTHON_HOME = '/usr/lib/python';
export const RUNTIME_FILE = `${PYTHON_HOME}/runtime.json`;
export const PACKAGES_FILE = `${PYTHON_HOME}/packages.json`;
export const WHEELS = `${PYTHON_HOME}/wheels`;

export const isPython = (path) => path.endsWith('.py');

const CACHE = 'bc:runtime:pyodide';
const CORE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];

/** 実行環境の本体。Service Workerが、保存したものを返す。 */
export const runtimeUrl = (version) => new URL(`../../@@runtime/pyodide/${version}/`, import.meta.url).href;
/** Pyodideが用意しているパッケージの配布元。 */
export const packagesUrl = (version) => `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;

/** イメージが使う版を読む。 @param fs { exists, readFile } @returns Pythonのイメージでなければ undefined */
export async function readRuntime(fs) {
  if (!await fs.exists(RUNTIME_FILE)) return undefined;
  const { python, pyodide } = JSON.parse(await fs.readFile(RUNTIME_FILE, 'utf-8'));
  // 受け取ったイメージの値も、取得先のURLに入る
  if (!/^\d+\.\d+\.\d+$/.test(pyodide)) throw new ContainerError('EINVAL', `${RUNTIME_FILE} の版が正しくありません: ${pyodide}`);
  return { python, pyodide };
}

/**
 * 実行環境がまだなければ取得して、ブラウザに保存する。
 * @param onPull 取得を始める前に呼ばれる
 * @returns 取得したら true、すでにあれば false
 */
export async function pullRuntime(version, { onPull = () => {} } = {}) {
  const cache = await caches.open(CACHE);
  const base = runtimeUrl(version);
  const missing = async () => {
    const found = await Promise.all(CORE.map((name) => cache.match(base + name)));
    return CORE.filter((_, i) => !found[i]);
  };
  if (!(await missing()).length) return false;
  return withLock('bc:runtime', 'exclusive', async () => {
    const names = await missing(); // 待っている間に、別のタブが取得したかもしれない
    if (!names.length) return false;
    onPull();
    await Promise.all(names.map(async (name) => {
      let response;
      try {
        response = await fetch(`https://cdn.jsdelivr.net/npm/pyodide@${version}/${name}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        // 途中で切れたものを残さないよう、読み終えてから保存する
        response = new Response(await response.arrayBuffer(), { headers: { 'content-type': response.headers.get('content-type') } });
      } catch (error) {
        throw new ContainerError('ENETWORK', `Pythonの実行環境を取得できません（${error.message}）。初回だけ、cdn.jsdelivr.net への接続が要ります`);
      }
      await cache.put(base + name, response);
    }));
    return true;
  });
}
