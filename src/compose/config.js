import { parseEnv, parseMounts } from '../core/container-options.js';
import { ContainerError } from '../core/errors.js';

export const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
/** なくても動き方が変わらないので、知らせたうえで読み飛ばすもの。 */
const IGNORED = new Set(['ports', 'expose', 'restart', 'container_name', 'hostname', 'networks', 'healthcheck',
  'labels', 'logging', 'init', 'tty', 'stdin_open', 'platform', 'pull_policy', 'develop']);
const SUPPORTED = new Set(['build', 'image', 'environment', 'volumes', 'depends_on']);

const invalid = (message) => new ContainerError('ECOMPOSE', message);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function loadYaml(text) {
  const { load, CORE_SCHEMA, types } = await import('../../vendor/js-yaml/js-yaml.js');
  try {
    return load(text, { schema: CORE_SCHEMA.extend({ implicit: [types.merge] }) });
  } catch (error) {
    if (!error.mark) throw invalid(error.message);
    throw invalid(`${error.mark.line + 1}行目を読み取れません（${error.reason}）`);
  }
}

/** ${NAME} の置き換えには対応していない。黙って文字のまま渡さず、知らせる。 */
function literal(text) {
  if (typeof text !== 'string') return text;
  if (/\$(?!\$)/.test(text.replaceAll('$$', ''))) {
    throw invalid(`$ を使った置き換えには対応していません: ${text}（$ そのものは $$ と書きます）`);
  }
  return text.replaceAll('$$', '$');
}

function readBuild(build) {
  const { context, ...others } = isObject(build) ? build : { context: build };
  const unknown = Object.keys(others);
  if (unknown.length) throw invalid(`build の ${unknown.join('、')} には対応していません。フォルダーだけを書いてください（例: build: ./api）`);
  const parts = String(literal(context ?? '')).split('/').filter((part) => part && part !== '.');
  if (!context || parts.includes('..') || String(context).startsWith('/')) {
    throw invalid(`build には、このフォルダーの中の場所を書いてください: ${context}`);
  }
  return parts;
}

function readEnvironment(environment = {}) {
  const entries = Array.isArray(environment)
    ? environment.map((text) => String(text).split(/=(.*)/s).slice(0, 2))
    : Object.entries(environment ?? {});
  return parseEnv(entries.map(([name, value]) => [name, literal(value)]));
}

/** @returns Map(compose.yaml での名前 → { name, isExternal }) */
function readVolumes(volumes, project) {
  if (volumes !== null && !isObject(volumes)) throw invalid('volumes は「名前:」を並べて書いてください');
  return new Map(Object.entries(volumes ?? {}).map(([key, options]) => {
    const { external = false, name, ...others } = options ?? {};
    const unknown = Object.keys(others).filter((option) => option !== 'driver' && option !== 'labels');
    if (unknown.length) throw invalid(`ボリューム ${key} の ${unknown.join('、')} には対応していません`);
    // ほかのプロジェクトの同じ名前と混ざらないようにする
    return [key, { name: literal(name) ?? (external ? key : `${project}_${key}`), isExternal: Boolean(external) }];
  }));
}

function readMounts(texts, volumes) {
  if (!Array.isArray(texts)) throw invalid('volumes は「- 名前:/パス」の形で書いてください');
  return texts.map((text) => {
    if (typeof text !== 'string') throw invalid('volumes は「- 名前:/パス」の形で書いてください');
    if (/^[./~]/.test(text)) {
      throw invalid(`手元のフォルダーは volumes では渡せません: ${text}（コードを動かすには build: ./フォルダー を使います。保存すると反映されます）`);
    }
    const [key, ...rest] = literal(text).split(':');
    const volume = volumes.get(key);
    if (!volume) throw invalid(`ボリューム ${key} が、一番下の volumes: に書かれていません`);
    return [volume.name, ...rest].join(':');
  });
}

/** 依存されるものが先に来るように並べる。 */
function sortByDependency(services) {
  const sorted = [];
  const state = new Map();
  const visit = (service, path) => {
    if (state.get(service) === 'done') return;
    if (state.get(service) === 'visiting') throw invalid(`depends_on が循環しています: ${[...path, service.service].join(' → ')}`);
    state.set(service, 'visiting');
    for (const name of service.dependsOn) {
      const dependency = services.find((other) => other.service === name);
      if (!dependency) throw invalid(`${service.service} の depends_on にある ${name} がありません`);
      visit(dependency, [...path, service.service]);
    }
    state.set(service, 'done');
    sorted.push(service);
  };
  for (const service of services) visit(service, []);
  return sorted;
}

/** compose.yaml に書かれた name。プロジェクト名を決めるために、先に読む。 */
export async function readName(text) {
  const name = (await loadYaml(text))?.name;
  return name === undefined || name === null ? undefined : String(literal(String(name)));
}

/**
 * compose.yaml を読む。
 * @returns {{
 *   services: { service: string, build?: string[], image?: string, env: object, volumes: string[], dependsOn: string[] }[],
 *   ownVolumes: string[],
 *   ignored: string[],
 * }} services は起動する順。build はフォルダーの階層。ignored は読み飛ばした項目
 */
export async function parseCompose(text, project) {
  const config = await loadYaml(text);
  if (!isObject(config) || !isObject(config.services) || !Object.keys(config.services).length) {
    throw invalid('services: の下に、サービスを1つ以上書いてください');
  }
  const unknown = Object.keys(config).filter((key) => (
    !['name', 'services', 'volumes', 'version', 'networks'].includes(key) && !key.startsWith('x-')));
  if (unknown.length) throw invalid(`${unknown.join('、')} には対応していません`);
  const volumes = readVolumes(config.volumes ?? null, project);
  const ignored = new Set();
  const services = Object.entries(config.services).map(([service, options]) => {
    if (!SERVICE_NAME.test(service)) throw invalid(`サービスの名前に使えるのは英小文字、数字、_ - です: ${service}`);
    if (!isObject(options)) throw invalid(`${service} に build か image を書いてください`);
    try {
      for (const key of Object.keys(options)) {
        if (IGNORED.has(key)) ignored.add(key);
        else if (!SUPPORTED.has(key) && !key.startsWith('x-')) throw invalid(`${key} には対応していません`);
      }
      const { build, image, environment, depends_on: dependsOn = [] } = options;
      if ((build === undefined) === (image === undefined)) throw invalid('build と image の、どちらか1つを書いてください');
      const mounts = readMounts(options.volumes ?? [], volumes);
      parseMounts(mounts);
      return {
        service,
        ...(build === undefined ? { image: String(literal(image)) } : { build: readBuild(build) }),
        env: readEnvironment(environment),
        volumes: mounts,
        dependsOn: Array.isArray(dependsOn) ? dependsOn : Object.keys(dependsOn ?? {}),
      };
    } catch (error) {
      if (error instanceof ContainerError) throw invalid(`${service}: ${error.detail}`);
      throw error;
    }
  });
  return {
    services: sortByDependency(services),
    ownVolumes: [...volumes.values()].filter((v) => !v.isExternal).map((v) => v.name),
    ignored: [...ignored],
  };
}
