import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Cdn } from '../src/npm/cdn.js';
import { syncPackages } from '../src/npm/packages.js';
import { draftProject } from '../src/npm/project.js';
import { packagesIn, parsePackage, relativePath, rewriteImports } from '../src/npm/specifiers.js';

// 実際のjsDelivrの応答と同じ形にした、小さな代役
const RESPONSES = {
  'a@%5E1/package.json': '{"version":"1.2.0"}',
  'a@%5E2/package.json': '{"version":"2.0.0"}',
  'b@*/package.json': '{"version":"3.0.0"}',
  'node-only@1/package.json': '{"version":"1.0.0"}',
  'types@1/package.json': '{"version":"1.0.0"}',
  'a@1.2.0/+esm': 'export default "a1";\n//# sourceMappingURL=/sm/x.map',
  'a@1.2.0/deep/sub/+esm': 'import a from"/npm/a@1.2.0/+esm";export default a',
  'a@2.0.0/+esm': 'export default "a2"',
  'b@3.0.0/+esm': 'import a from"/npm/a@1.9.9/+esm";import c from"/npm/@s/c@1.0.0/+esm";export{a,c}',
  '@s/c@1.0.0/+esm': 'import"/npm/b@3.0.0/+esm";export default 1',
  'a@1.9.9/+esm': 'export default "a199"',
  'node-only@1.0.0/+esm': '/**\n * Failed to bundle using Rollup v4: the file imports an unsupported Node.js built-in module "node:net".\n */\nthrow 1',
};
let requested, contents, project, cdn;
beforeEach(() => {
  requested = [];
  cdn = new Cdn(async (url) => {
    const path = url.replace('https://cdn.jsdelivr.net/npm/', '');
    requested.push(path);
    return new Response(RESPONSES[path] ?? '', { status: path in RESPONSES ? 200 : 404 });
  });
  contents = {};
  project = draftProject(contents, '/app');
});
const sync = (dependencies, required) => syncPackages(project, { cdn, dependencies, required: new Set(required) });
const installed = () => Object.keys(contents).filter((p) => p.endsWith('.esm.js')).map((p) => p.replace('/app/node_modules/', '')).sort();

test('パッケージの指定を見分ける', () => {
  assert.deepEqual(parsePackage('@s/c/x/y.js'), { name: '@s/c', subpath: 'x/y.js' });
  for (const other of ['./a', '/a', '../a', 'https://x/y', 'node:fs', '#x', 'a/../../b', '@s']) assert.equal(parsePackage(other), undefined, other);
});

test('importだけを書き換え、文字列やコメントには触れない', () => {
  const source = `import a from 'a'; import("a"); import(a); export * from "./a"; /* import 'a' */ const s = "import 'a'";`;
  assert.equal(rewriteImports(source, (s) => (s === 'a' ? './X' : undefined)),
    `import a from './X'; import("./X"); import(a); export * from "./a"; /* import 'a' */ const s = "import 'a'";`);
  assert.equal(relativePath('a@1/x/y.js', 'b@1/z.js'), '../../b@1/z.js');
  assert.equal(relativePath('a@1/x.js', 'a@1/y.js'), './y.js');
});

test('JSとHTMLから、使っているパッケージを集める', () => {
  assert.deepEqual(packagesIn('a.js', 'import "a/b"; import "./c"; import "https://x"'), ['a/b']);
  assert.deepEqual(packagesIn('a.html', '<script>import "no"</script><script type="module" async>import "yes"</script>'), ['yes']);
  assert.deepEqual(packagesIn('a.js', 'import {'), []);
});

test('依存も含めて取得し、直接入れたものに揃え、2回目は通信しない', async () => {
  contents['/app/server.js'] = 'import "a/deep/sub"; import "b"; import "zzz";';
  const report = await sync({ a: '^1', b: '*' });
  assert.deepEqual(report, { added: ['a@1.2.0', 'b@3.0.0'], failed: [], missing: ['zzz'] });
  // bが求める a@1.9.9 ではなく、直接入れた a@1.2.0 を共有する
  assert.deepEqual(installed(), ['@s/c@1.0.0/_root.esm.js', 'a@1.2.0/_root.esm.js', 'a@1.2.0/deep/sub.esm.js', 'b@3.0.0/_root.esm.js']);
  assert.match(contents['/app/node_modules/b@3.0.0/_root.esm.js'], /"\.\.\/a@1\.2\.0\/_root\.esm\.js".*"\.\.\/@s\/c@1\.0\.0\/_root\.esm\.js"/);
  assert.match(contents['/app/node_modules/@s/c@1.0.0/_root.esm.js'], /"\.\.\/\.\.\/b@3\.0\.0/);
  assert.doesNotMatch(contents['/app/node_modules/a@1.2.0/_root.esm.js'], /sourceMapping/);
  requested.length = 0;
  assert.deepEqual((await sync({ a: '^1', b: '*' })).added, []);
  assert.deepEqual(requested, []);
});

test('メジャーバージョンが違えば、それぞれを入れる', async () => {
  await sync({ a: '^2', b: '*' });
  assert.ok(installed().includes('a@2.0.0/_root.esm.js') && installed().includes('a@1.9.9/_root.esm.js'));
});

test('更新や削除で、使わなくなったファイルを消す', async () => {
  await sync({ a: '^1', b: '*' });
  await sync({ a: '^2' });
  assert.deepEqual(installed(), ['a@2.0.0/_root.esm.js']);
  await sync({});
  assert.deepEqual(installed(), []);
});

test('入れられないものは理由を返し、ほかは入れる', async () => {
  contents['/app/server.js'] = 'import "node-only";';
  const report = await sync({ 'node-only': '1', a: '^1', none: '1', types: '1', local: 'file:../x' });
  assert.deepEqual(report.added, ['a@1.2.0']);
  assert.equal(report.failed.length, 3); // 使っていない types は数えない
  assert.match(report.failed.join(), /node:net/);
  assert.match(report.failed.join(), /見つかりません: none@1/);
  assert.match(report.failed.join(), /file:/);
  assert.deepEqual(installed(), ['a@1.2.0/_root.esm.js']);
  requested.length = 0;
  const again = await sync({ 'node-only': '1', a: '^1', types: '1' });
  assert.match(again.failed.join(), /^EUNSUPPORTED: node-only[^:]*node:net/);
  assert.deepEqual(requested, []); // 入れられないと分かったものは、取りに行かない
  const before = { ...contents };
  await assert.rejects(sync({ a: '^1', 'node-only': '1' }, ['node-only']), { code: 'EUNSUPPORTED' });
  assert.deepEqual(contents, before);
});
