import { compile, isModule, jsxSourceIn } from '../build/compile.js';
import { ContainerError } from '../core/errors.js';
import { parseCdnPath } from './cdn.js';
import { importsIn, parsePackage, relativePath, rewriteImports, scriptsIn } from './specifiers.js';

export const MODULES = 'node_modules';
/**
 * node_modules の目次。
 *   packages: { 名前: { range, version } }
 *   imports:  { importの指定: ファイル }
 *   files:    { ファイル: [依存するファイル] }
 *   unusable: { ファイル: { code, message } }  入れられないと分かったもの。保存のたびに取りに行かないため
 * ファイルは node_modules からの相対パス。
 */
export const INDEX = `${MODULES}/.imports.json`;

const fileOf = ({ name, version, subpath }) => `${name}@${version}/${subpath || '_root'}.esm.js`;
const majorOf = (version) => version.split('.')[0];

async function readJson(project, path) {
  const text = await project.read(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ContainerError('EJSON', `${path}: ${error.message}`);
  }
}

export const readManifest = async (project) => await readJson(project, 'package.json') ?? {};
export const readIndex = async (project) => (
  await readJson(project, INDEX) ?? { packages: {}, imports: {}, files: {}, unusable: {} });

/** ソースが実際に import している指定を集める。hono/cors のような指定は、使うものだけを取得するため。 */
async function scanSources(project) {
  const used = new Set();
  const broken = [];
  const jsxImportSource = jsxSourceIn(await project.read('tsconfig.json'));
  for (const path of await project.list()) {
    if (path.startsWith(`${MODULES}/`) || !(isModule(path) || path.endsWith('.html'))) continue;
    const text = await project.read(path);
    try {
      // 変換すると、型だけの import が消え、JSXに必要な import が増える
      const sources = isModule(path) ? [await compile(path, text, { jsxImportSource })] : scriptsIn(text);
      for (const specifier of sources.flatMap(importsIn)) if (parsePackage(specifier)) used.add(specifier);
    } catch (error) {
      broken.push(error.message);
    }
  }
  return { used, broken };
}

/**
 * dependencies に合わせて node_modules を整える。足りないものだけを取得する。
 * @param project ファイルの読み書き { list, read, write, remove }。パスはプロジェクトからの相対
 * @param required 取得できなければ全体を失敗にする名前。ほかは failed で返す
 * @returns {{ added: string[], failed: string[], missing: string[], broken: string[] }}
 *   missing は、import しているのに dependencies にない名前。broken は、変換できなかったソースの理由
 */
export async function syncPackages(project, { cdn, dependencies, required = new Set() }) {
  const previous = await readIndex(project);
  const failed = [];
  const attempt = async (action, isImportant) => {
    try {
      return await action();
    } catch (error) {
      if (isImportant === 'required') throw error;
      if (isImportant) failed.push(error.message);
      return undefined;
    }
  };

  const packages = {};
  await Promise.all(Object.entries(dependencies).map(async ([name, range]) => {
    const kept = previous.packages[name];
    const version = kept?.range === range ? kept.version
      : await attempt(() => cdn.version(name, range), required.has(name) ? 'required' : true);
    if (version) packages[name] = { range, version };
  }));

  const { used, broken } = await scanSources(project);
  const missing = new Set();
  for (const specifier of used) {
    const { name } = parsePackage(specifier);
    if (!Object.hasOwn(dependencies, name)) missing.add(name);
  }

  const files = {};
  const sources = new Map(); // 新しく取得したもの: ファイル → 中身
  const imports = {};
  const unusable = {};
  for (const specifier of new Set([...Object.keys(packages), ...used])) {
    const { name, subpath } = parsePackage(specifier) ?? {};
    if (!Object.hasOwn(packages, name)) continue;
    const root = { name, version: packages[name].version, subpath };
    // 型だけのパッケージなど、入口のないものもある。使っていなければ問題にしない
    const importance = required.has(specifier) ? 'required' : used.has(specifier);
    const file = fileOf(root);
    const graph = await attempt(async () => {
      const reason = importance !== 'required' && previous.unusable[file];
      try {
        if (reason) throw new ContainerError(reason.code, reason.message);
        return await fetchGraph(root, { cdn, packages, known: { ...previous.files, ...files } });
      } catch (error) {
        // 通信の失敗は、次に直っているかもしれないので覚えない
        if (['E404', 'EUNSUPPORTED'].includes(error.code)) {
          unusable[file] = { code: error.code, message: reason ? reason.message : error.message.replace(`${error.code}: `, '') };
        }
        throw error;
      }
    }, importance);
    if (!graph) continue;
    Object.assign(files, graph.files);
    for (const [path, source] of graph.sources) sources.set(path, source);
    imports[specifier] = file;
  }

  for (const [file, source] of sources) await project.write(`${MODULES}/${file}`, source);
  const index = { packages, imports, files, unusable };
  if (JSON.stringify(index) !== JSON.stringify(previous)) await project.write(INDEX, JSON.stringify(index));
  await removeUnused(project, Object.keys(previous.files), Object.keys(files));

  const added = Object.entries(packages)
    .filter(([name, { version }]) => previous.packages[name]?.version !== version)
    .filter(([name]) => Object.keys(imports).some((specifier) => parsePackage(specifier).name === name))
    .map(([name, { version }]) => `${name}@${version}`);
  return { added, failed, missing: [...missing], broken };
}

/** 1つの指定と、それが必要とするファイルをすべて集める。取得済みのものは取りに行かない。 */
async function fetchGraph(root, { cdn, packages, known }) {
  const files = {};
  const sources = new Map();
  let frontier = new Map([[fileOf(root), root]]);
  while (frontier.size) {
    const next = new Map();
    const visit = async ([file, module]) => {
      if (known[file]) {
        files[file] = known[file];
        for (const dependency of known[file]) next.set(dependency, null);
        return;
      }
      if (!module) throw new ContainerError('EINDEX', `${INDEX} が壊れています。${MODULES} を消してからやり直してください`);
      const dependencies = new Set();
      const source = rewriteImports(await cdn.module(module), (specifier) => {
        const dependency = parseCdnPath(specifier);
        if (!dependency) return undefined;
        // reactが2つ入って壊れるのを防ぐため、メジャーバージョンが同じなら、直接入れたものに揃える
        const direct = packages[dependency.name];
        if (direct && majorOf(direct.version) === majorOf(dependency.version)) dependency.version = direct.version;
        const target = fileOf(dependency);
        dependencies.add(target);
        next.set(target, dependency);
        return relativePath(file, target);
      });
      files[file] = [...dependencies];
      sources.set(file, source);
    };
    await Promise.all([...frontier].map(visit));
    frontier = new Map([...next].filter(([file]) => !files[file]));
  }
  return { files, sources };
}

async function removeUnused(project, before, after) {
  const directoryOf = (file) => file.split('/').slice(0, file.startsWith('@') ? 2 : 1).join('/');
  const kept = new Set(after);
  const keptDirectories = new Set(after.map(directoryOf));
  const targets = new Set(before.filter((file) => !kept.has(file)).map((file) => (
    keptDirectories.has(directoryOf(file)) ? file : directoryOf(file))));
  for (const target of targets) await project.remove(`${MODULES}/${target}`);
}
