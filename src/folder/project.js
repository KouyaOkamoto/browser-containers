import { parseEnv, parseMounts } from '../core/container-options.js';
import { ContainerError } from '../core/errors.js';
import { languageOf } from '../core/language.js';
import { normalizePath } from '../core/overlay-fs.js';

export const CONFIG = 'container.json';
export const APP_DIR = '/app';

/**
 * フォルダーの中身から、どう動かすかを決める。
 *   container.json があれば、その servers（{ "3000": "server.js" }）と from に従う
 *     env（{ "NAME": "値" }）と volumes（["名前:/パス"]）も書ける
 *   server.js（.ts、.tsx など）があれば、3000番のサーバーとして動かす
 *   main.py か app.py があれば、8000番のPythonのサーバーとして動かす
 *   Main.java があれば、8080番のJavaのサーバーとして動かす
 *   main.wasm があれば、8080番のCGIのサーバーとして動かす
 *   index.html があれば、静的サイトとして8080番で配信する
 * @param files Map(相対パス → File)
 * @returns {{ from: string, servers: object, env?: object, volumes?: string[] }}
 */
export async function readProject(files) {
  if (files.has(CONFIG)) return readConfig(files);
  const server = ['js', 'mjs', 'ts', 'tsx', 'jsx'].map((extension) => `server.${extension}`).find((path) => files.has(path));
  if (server) return { from: 'base', servers: { 3000: `${APP_DIR}/${server}` } };
  const python = ['main.py', 'app.py'].find((path) => files.has(path));
  if (python) return { from: 'python', servers: { 8000: `${APP_DIR}/${python}` } };
  if (files.has('Main.java')) return { from: 'java', servers: { 8080: `${APP_DIR}/Main.java` } };
  if (files.has('main.wasm')) return { from: 'base', servers: { 8080: `${APP_DIR}/main.wasm` } };
  if (files.has('index.html')) return { from: 'static', servers: {} };
  throw new ContainerError('ENOENTRY',
    `動かすものが見つかりません。フォルダーの直下に server.js（server.ts）、main.py、Main.java、main.wasm、index.html、${CONFIG} のどれかを置いてください${files.has('Dockerfile') ? '。Dockerfile から作るには、build -t 名前 を使います' : ''}`);
}

async function readConfig(files) {
  const invalid = (message) => new ContainerError('ECONFIG', `${CONFIG}: ${message}`);
  let config;
  try {
    config = JSON.parse(await files.get(CONFIG).text());
  } catch (error) {
    throw invalid(error.message);
  }
  const { from: base, servers, env = {}, volumes = [] } = config ?? {};
  const images = Object.values(servers ?? {}).map((entry) => languageOf(String(entry)).image);
  const from = base ?? images.find((image) => image !== 'base') ?? 'base';
  if (typeof from !== 'string') throw invalid('from はイメージ名の文字列にしてください');
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw invalid('env は { "NAME": "値" } の形で書いてください');
  if (!Array.isArray(volumes)) throw invalid('volumes は ["名前:/パス"] の形で書いてください');
  try {
    parseEnv(Object.entries(env));
    if (parseMounts(volumes).some(({ path }) => path === APP_DIR)) {
      throw new ContainerError('EINVAL', `${APP_DIR} はフォルダーの中身が入る場所なので、ボリュームは置けません`);
    }
  } catch (error) {
    throw invalid(error.detail);
  }
  if (!servers || typeof servers !== 'object' || !Object.keys(servers).length) {
    throw invalid('servers に { "3000": "server.js" } の形で書いてください');
  }
  const resolved = {};
  for (const [port, entry] of Object.entries(servers)) {
    if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw invalid(`ポート番号が正しくありません: ${port}`);
    const path = typeof entry === 'string' ? normalizePath(`/${entry}`) : '';
    if (!files.has(path.slice(1))) throw invalid(`ファイルがありません: ${entry}`);
    resolved[port] = APP_DIR + path;
  }
  return { from, servers: resolved, env, volumes };
}
