// npmパッケージの型定義（.d.ts）を集める。エディターの補完にだけ使い、コンテナには入れない。
import { parsePackage } from './specifiers.js';

const MAX_FILES = 3000;
const CONCURRENCY = 24;
const CONDITIONS = ['types', 'import', 'default'];

/** './a.js' の型は './a.d.ts' にある。ありうるファイルを順に返す。 */
export function declarationsFor(path) {
  if (/\.d\.[cm]?ts$/.test(path)) return [path];
  const [, stem, kind] = /^(.+)\.([cm]?)[jt]sx?$/.exec(path) ?? [];
  if (stem) return kind ? [`${stem}.d.${kind}ts`, `${stem}.d.ts`] : [`${stem}.d.ts`];
  return [`${path}.d.ts`, `${path}/index.d.ts`];
}

/** package.json の exports から、条件に合う行き先を選ぶ。 */
function selectTarget(target) {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) return target.map(selectTarget).find(Boolean);
  for (const [condition, value] of Object.entries(target ?? {})) {
    const found = CONDITIONS.includes(condition) && selectTarget(value);
    if (found) return found;
  }
  return undefined;
}

/** パッケージの入口（'' か 'cors' など）の型がありうるファイルを、順に返す。 */
export function entryCandidates(manifest, subpath) {
  const clean = (path) => path.replace(/^\.\//, '');
  const { exports } = manifest;
  if (exports) {
    const isMap = typeof exports === 'object' && Object.keys(exports).some((key) => key.startsWith('.'));
    const map = isMap ? exports : { '.': exports };
    const key = subpath ? `./${subpath}` : '.';
    let target = selectTarget(map[key]);
    if (!target) {
      for (const [pattern, value] of Object.entries(map)) {
        const [head, tail] = pattern.split('*');
        if (tail === undefined || !key.startsWith(head) || !key.endsWith(tail) || key.length < pattern.length) continue;
        target = selectTarget(value)?.replaceAll('*', key.slice(head.length, key.length - tail.length));
        if (target) break;
      }
    }
    if (target) {
      // exports に型の指定がなく、types だけに書かれていることもある
      const types = !subpath && (manifest.types ?? manifest.typings);
      return [...declarationsFor(clean(target)), ...(types ? declarationsFor(clean(types)) : [])];
    }
    if (subpath) return [];
  }
  return declarationsFor(clean(subpath || manifest.types || manifest.typings || manifest.main || 'index'));
}

/** 型定義が参照する先。コメントの中の例も拾うが、存在しなければ読み飛ばされる。 */
export function referencesIn(source) {
  const modules = [...source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*(['"])([^'"\n]+)\1/g)].map(([, , path]) => path);
  const references = [...source.matchAll(/^\s*\/\/\/\s*<reference\s+(path|types)\s*=\s*["']([^"']+)["']/gm)];
  return {
    modules: [...new Set(modules)],
    paths: references.filter(([, kind]) => kind === 'path').map(([, , path]) => path),
    types: references.filter(([, kind]) => kind === 'types').map(([, , name]) => name),
  };
}

function join(base, relative) {
  const parts = base.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!parts.length) return undefined; // パッケージの外
      parts.pop();
    } else if (part !== '.' && part !== '') parts.push(part);
  }
  return parts.join('/');
}

const typesPackage = (name) => `@types/${name.replace(/^@([^/]+)\//, '$1__')}`;

function limiter(limit) {
  let running = 0;
  const waiting = [];
  return async (task) => {
    if (running >= limit) await new Promise((resolve) => waiting.push(resolve));
    running++;
    try {
      return await task();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

/**
 * @param packages { 名前: { version } }  入っているパッケージ
 * @param specifiers import している指定（'hono/cors' など）
 * @param ranges 型のパッケージのバージョン指定 { '@types/react': '^19' }
 * @param fetchText '名前@バージョン/パス' の中身を返す関数。なければ undefined、通信できなければ例外
 * @returns {{ files: Map<string, string>, isComplete: boolean }} files は、node_modules からの相対パス → 中身
 */
export async function collectTypes({ packages, specifiers, ranges = {}, fetchText }) {
  const limit = limiter(CONCURRENCY);
  const read = (path) => limit(() => fetchText(path));
  const files = new Map();
  const loaded = new Map(); // 名前 → パッケージ（同じ名前は、最初に決まったバージョンに揃える）
  let isComplete = true;

  // 型定義は互いに参照し合うので、たどった先の完了は待たず、最後にまとめて待つ
  const following = new Set();
  const inBackground = (promise) => {
    // 一部を取得できなくても、取れたものは使う
    const settled = promise.catch(() => { isComplete = false; }).then(() => following.delete(settled));
    following.add(settled);
  };

  const load = (name, wanted) => {
    const range = /[:/]/.test(wanted) ? '*' : wanted; // workspace:* や file:../x
    if (!loaded.has(name)) {
      loaded.set(name, read(`${name}@${range}/package.json`).then((text) => {
        const manifest = text && JSON.parse(text);
        return manifest && { name, version: manifest.version, manifest, entries: {} };
      }));
    }
    return loaded.get(name);
  };

  /** 候補のうち最初にあったファイルを取り込む。その先は裏でたどる。 @returns 見つかったパス */
  async function visit(pack, candidates) {
    for (const path of candidates) {
      const file = `${pack.name}/${path}`;
      if (files.has(file)) return path;
      if (files.size >= MAX_FILES) { isComplete = false; return undefined; }
      const source = await read(`${pack.name}@${pack.version}/${path}`);
      if (source === undefined) continue;
      if (files.has(file)) return path;
      files.set(file, source);
      inBackground(follow(pack, path, source));
      return path;
    }
    return undefined;
  }

  async function follow(pack, from, source) {
    const { modules, paths, types } = referencesIn(source);
    const inside = [...modules.filter((path) => /^\.\.?(\/|$)/.test(path)), ...paths].map((path) => join(from, path)).filter((path) => path !== undefined);
    const dependencies = { ...pack.manifest.peerDependencies, ...pack.manifest.dependencies };
    const outside = [...modules, ...types.filter((name) => name !== 'node')]
      .filter((specifier) => {
        const name = parsePackage(specifier)?.name;
        // Node.jsの標準機能や、宣言されていないものは追わない
        return name && name !== pack.name && (Object.hasOwn(dependencies, name) || Object.hasOwn(dependencies, typesPackage(name)));
      });
    await Promise.all([
      ...inside.map((path) => visit(pack, declarationsFor(path || 'index'))),
      ...outside.map((specifier) => {
        const { name } = parsePackage(specifier);
        return enter(specifier, packages[name]?.version ?? dependencies[name], dependencies[typesPackage(name)]);
      }),
      ...modules.filter((specifier) => parsePackage(specifier)?.name === pack.name).map((specifier) => open(pack, parsePackage(specifier).subpath)),
    ]);
  }

  /** パッケージの入口を1つ開く。 @returns 型があったか */
  async function open(pack, subpath) {
    pack.entries[subpath] ??= visit(pack, entryCandidates(pack.manifest, subpath));
    return await pack.entries[subpath] !== undefined;
  }

  const entering = new Set();
  /** パッケージ自身に型がなければ、@types を探す。 */
  async function enter(specifier, range, typesRange) {
    if (entering.has(specifier)) return;
    entering.add(specifier);
    const { name, subpath } = parsePackage(specifier);
    const pack = range && await load(name, range);
    if (pack && await open(pack, subpath)) return;
    if (name.startsWith('@types/')) return;
    const typesName = typesPackage(name);
    const major = pack?.version.split('.')[0];
    const types = await load(typesName, typesRange ?? ranges[typesName] ?? major ?? '*');
    if (types) await open(types, subpath);
  }

  for (const specifier of new Set(specifiers)) {
    const version = packages[parsePackage(specifier)?.name]?.version;
    if (version) inBackground(enter(specifier, version));
  }
  while (following.size) await Promise.all(following);

  // TypeScriptの設定によって入口の探し方が違うので、どの設定でも見つかる package.json を作る
  for (const promise of loaded.values()) {
    const pack = await promise.catch(() => undefined);
    if (!pack) continue;
    const entries = [];
    for (const [subpath, found] of Object.entries(pack.entries)) {
      const path = await found.catch(() => undefined);
      if (path) entries.push([subpath, `./${path}`]);
    }
    if (!entries.length) continue;
    files.set(`${pack.name}/package.json`, JSON.stringify({
      name: pack.name,
      version: pack.version,
      type: pack.manifest.type,
      types: entries.find(([subpath]) => !subpath)?.[1],
      exports: Object.fromEntries(entries.map(([subpath, path]) => [subpath ? `./${subpath}` : '.', { types: path }])),
      typesVersions: { '*': Object.fromEntries(entries.filter(([subpath]) => subpath).map(([subpath, path]) => [subpath, [path]])) },
    }, null, 2));
  }
  return { files, isComplete };
}
