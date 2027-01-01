import { ContainerError } from '../core/errors.js';
import { parentOf } from '../core/overlay-fs.js';
import { parseOptions, usage } from '../shell/parse.js';
import { Cdn } from './cdn.js';
import { readIndex, readManifest, syncPackages } from './packages.js';
import { containerProject } from './project.js';
import { parsePackage } from './specifiers.js';

const USAGE = 'npm install [パッケージ[@バージョン] ...]、npm uninstall パッケージ、npm ls';

/** 'hono@^4' → { name: 'hono', range: '^4' } */
function parseRequest(text) {
  const [, name, range] = /^(@?[^@]+)(?:@(.+))?$/.exec(text) ?? [];
  const parsed = name && parsePackage(name);
  if (!parsed || parsed.subpath) throw new ContainerError('EINVAL', `パッケージ名が正しくありません: ${text}`);
  return { name, range };
}

/** npmと同じく、package.json のある一番近い親を探す。なければ今いる場所を使う。 */
async function findRoot(engine, id, cwd) {
  for (let dir = cwd; ; dir = parentOf(dir)) {
    if (await engine.fs(id, 'exists', `${dir === '/' ? '' : dir}/package.json`)) return dir;
    if (dir === '/') return cwd;
  }
}

/** コンテナの中の npm コマンド。 */
export async function npm([command, ...args], { engine, container, cwd, cdn = new Cdn() }) {
  const root = await findRoot(engine, container.id, cwd);
  const project = containerProject(engine, container.id, root);
  const { rest } = parseOptions(args, {
    flags: ['-S', '--save', '--production', '--no-audit', '--no-fund', '--silent'], values: ['--omit'],
  });
  const manifest = await readManifest(project);
  const dependencies = { ...manifest.dependencies };

  switch (command) {
    case 'install':
    case 'ci':
    case 'i':
    case 'add': {
      const requests = rest.map(parseRequest);
      await Promise.all(requests.map(async ({ name, range = 'latest' }) => {
        // latest のようなタグは、package.json には実際のバージョンで残す
        dependencies[name] = /\d|\*/.test(range) ? range : `^${await cdn.version(name, range)}`;
      }));
      return finish(new Set(requests.map(({ name }) => name)));
    }
    case 'uninstall':
    case 'remove':
    case 'rm': {
      if (!rest.length) throw usage('npm uninstall パッケージ');
      for (const name of rest) {
        if (!Object.hasOwn(dependencies, name)) throw new ContainerError('ENOENT', `入っていません: ${name}`);
        delete dependencies[name];
      }
      return finish();
    }
    case 'ls':
    case 'list': {
      const { packages } = await readIndex(project);
      return Object.entries(packages).map(([name, { version }]) => `${name}@${version}`).join('\n') || '（まだ何も入っていません）';
    }
    case 'run':
    case 'start':
    case 'test':
      throw new ContainerError('ENOSYS', 'package.json の scripts は実行できません。サーバーは保存や restart で起動し直します');
    default:
      throw usage(USAGE);
  }

  async function finish(required) {
    const changed = JSON.stringify(dependencies) !== JSON.stringify(manifest.dependencies ?? {});
    const report = await syncPackages(project, { cdn, dependencies, required });
    if (changed) {
      const sorted = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => (a < b ? -1 : 1)));
      await project.write('package.json', `${JSON.stringify({ ...manifest, dependencies: sorted }, null, 2)}\n`);
    }
    await engine.restartServers(container.id);
    const lines = [
      report.added.length ? `入れました: ${report.added.join('、')}` : changed ? '取り除きました' : '変更はありません',
      ...report.failed,
    ];
    if (changed && container.image.startsWith('folder/')) {
      lines.push(`手元の package.json には書き込みません。残すには、次の内容にしてください:\n"dependencies": ${JSON.stringify(dependencies)}`);
    }
    return lines.join('\n');
  }
}
