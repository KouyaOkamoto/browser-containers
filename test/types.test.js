// npmパッケージの型定義を集める処理を、小さな代役のファイルで確かめる。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectTypes, declarationsFor, entryCandidates, referencesIn } from '../src/npm/types.js';

const collect = async (responses, packages, specifiers, ranges) => {
  const { files, isComplete } = await collectTypes({
    packages: Object.fromEntries(Object.entries(packages).map(([name, version]) => [name, { version }])),
    specifiers,
    ranges,
    fetchText: async (path) => {
      if (responses[path] instanceof Error) throw responses[path];
      return typeof responses[path] === 'object' ? JSON.stringify(responses[path]) : responses[path];
    },
  });
  return { files: [...files.keys()].sort(), read: (path) => JSON.parse(files.get(path)), isComplete };
};

test('JavaScriptのファイル名から、型定義のファイル名を求める', () => {
  assert.deepEqual(declarationsFor('a/b.js'), ['a/b.d.ts']);
  assert.deepEqual(declarationsFor('a.mjs'), ['a.d.mts', 'a.d.ts']);
  assert.deepEqual(declarationsFor('a.d.cts'), ['a.d.cts']);
  assert.deepEqual(declarationsFor('a'), ['a.d.ts', 'a/index.d.ts']);
});

test('package.jsonから型の入口を選ぶ', () => {
  assert.deepEqual(entryCandidates({ types: './x.d.ts' }, ''), ['x.d.ts']);
  assert.deepEqual(entryCandidates({}, 'sub'), ['sub.d.ts', 'sub/index.d.ts']);
  const exports = { '.': { require: './c.cjs', import: { types: './t.d.ts', default: './m.js' } }, './f/*': './dist/*.js' };
  assert.deepEqual(entryCandidates({ exports }, ''), ['t.d.ts']);
  assert.deepEqual(entryCandidates({ exports }, 'f/a'), ['dist/a.d.ts']);
  assert.deepEqual(entryCandidates({ exports }, 'secret'), []);
  assert.deepEqual(entryCandidates({ exports: './m.js', types: 't.d.ts' }, ''), ['m.d.ts', 't.d.ts']);
});

test('型定義が参照する先を集める', () => {
  const source = '/// <reference path="./g.d.ts" />\n/// <reference types="node" />\nimport a from "a";\nexport * from \'./b.js\';\ntype C = import("c").C;';
  assert.deepEqual(referencesIn(source), { modules: ['a', './b.js', 'c'], paths: ['./g.d.ts'], types: ['node'] });
});

test('互いに参照し合う型と、依存先の型をたどる', async () => {
  const { files, read, isComplete } = await collect({
    'a@1.0.0/package.json': { version: '1.0.0', types: 'i.d.ts', dependencies: { b: '^2' } },
    'a@1.0.0/i.d.ts': "export * from './j.js'; import 'b'; import 'undeclared'; import '../../outside';",
    'a@1.0.0/j.d.ts': "export * from './i.js';",
    'a@1.0.0/sub.d.ts': 'export {}',
    'b@^2/package.json': { version: '2.3.0' },
    'b@2.3.0/index.d.ts': 'export {}',
  }, { a: '1.0.0' }, ['a', 'a/sub', 'not-installed']);
  assert.deepEqual(files, ['a/i.d.ts', 'a/j.d.ts', 'a/package.json', 'a/sub.d.ts', 'b/index.d.ts', 'b/package.json']);
  assert.deepEqual(read('a/package.json').exports, { '.': { types: './i.d.ts' }, './sub': { types: './sub.d.ts' } });
  assert.equal(isComplete, true);
});

test('型のないパッケージは @types を使い、指定されたバージョンを優先する', async () => {
  const responses = {
    'r@19.1.0/package.json': { version: '19.1.0' },
    '@types/r@19/package.json': { version: '19.0.0' },
    '@types/r@19.0.0/index.d.ts': 'export {}',
    '@types/r@~18/package.json': { version: '18.0.0' },
    '@types/r@18.0.0/index.d.ts': 'export {}',
  };
  assert.equal((await collect(responses, { r: '19.1.0' }, ['r'])).read('@types/r/package.json').version, '19.0.0');
  assert.equal((await collect(responses, { r: '19.1.0' }, ['r'], { '@types/r': '~18' })).read('@types/r/package.json').version, '18.0.0');
});

test('一部を取得できなくても、取れた型は使う', async () => {
  const { files, isComplete } = await collect({
    'a@1.0.0/package.json': { version: '1.0.0' },
    'a@1.0.0/index.d.ts': 'export {}',
    'b@1.0.0/package.json': new Error('offline'),
  }, { a: '1.0.0', b: '1.0.0' }, ['a', 'b']);
  assert.deepEqual(files, ['a/index.d.ts', 'a/package.json']);
  assert.equal(isComplete, false);
});
