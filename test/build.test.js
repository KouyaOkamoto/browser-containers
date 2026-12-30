import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile, isModule, jsxSourceIn } from '../src/build/compile.js';
import { loadModule } from '../src/build/load-module.js';
import { syncPackages } from '../src/npm/packages.js';
import { draftProject } from '../src/npm/project.js';

const fakeFs = (files) => ({
  exists: async (path) => path in files || Object.keys(files).some((key) => key.startsWith(`${path}/`)),
  stat: async (path) => ({ type: path in files ? 'file' : 'dir' }),
  readFile: async (path) => files[path],
});

test('TypeScriptとJSXを、行番号を保って変換する', async () => {
  const code = await compile('/a.tsx', `import type { T } from 'types';
import { X, type U } from 'x';
interface I { a: string }

export const v = (a: T) => <b>{a satisfies U}{X}</b>;`);
  assert.match(code.split('\n')[4], /^export const v = \(a\) => _jsx/);
  assert.match(code, /"react\/jsx-runtime"/);
  assert.doesNotMatch(code, /types|interface/);
  assert.equal(await compile('/a.js', 'const a = <b/>'), 'const a = <b/>');
});

test('変換できないときは、場所を伝える', async () => {
  await assert.rejects(compile('/app/a.ts', 'let ok;\nconst a: = 1;'), { code: 'ESYNTAX', message: 'ESYNTAX: /app/a.ts:2:10 Unexpected token' });
});

test('JSXの行き先を、tsconfig.json とコメントで変えられる', async () => {
  assert.equal(jsxSourceIn('{\n // "jsxImportSource": "no",\n "compilerOptions": { "jsxImportSource": "hono/jsx" } }'), 'hono/jsx');
  assert.equal(jsxSourceIn(undefined), undefined);
  assert.match(await compile('/a.jsx', '/** @jsxImportSource preact */\n<b/>', { jsxImportSource: 'x' }), /"preact\/jsx-runtime"/);
});

test('import できるソースを見分ける', () => {
  assert.deepEqual(['a.js', 'a.mjs', 'a.ts', 'a.mts', 'a.tsx', 'a.jsx', 'a.d.ts', 'a.json', 'a.css'].filter(isModule),
    ['a.js', 'a.mjs', 'a.ts', 'a.mts', 'a.tsx', 'a.jsx']);
});

test('拡張子の省略や .js 表記から、実際のファイルを見つける', async () => {
  const fs = fakeFs({
    '/app/main.js': "import './a'; import './b.js'; import './dir'; import './c.js'; import './none'; import 'pkg'; import './s.css';",
    '/app/a.tsx': '', '/app/b.ts': '', '/app/dir/index.ts': '', '/app/c.js': '', '/app/c.ts': '', '/app/s.css': '',
    '/app/node_modules/.imports.json': '{"imports":{"pkg":"pkg@1/_root.esm.js"}}',
  });
  const common = "import './a.tsx'; import './b.ts'; import './dir/index.ts'; import './c.js'; import './none'; ";
  assert.equal(await loadModule(fs, '/app/main.js'), `${common}import './node_modules/pkg@1/_root.esm.js'; import './s.css';`);
  assert.equal(await loadModule(fs, '/app/main.js', { forPage: true }), `${common}import 'pkg'; import './s.css?import';`);
});

test('パッケージを探すとき、型だけの import は数えず、JSXの分は数える', async () => {
  const project = draftProject({
    '/app/a.tsx': "import type { A } from 'types'; import b from 'b'; export default <b>{b}</b>;",
    '/app/bad.ts': 'const : = 1',
  }, '/app');
  const { missing, broken } = await syncPackages(project, { dependencies: {} });
  assert.deepEqual(missing.sort(), ['b', 'react']);
  assert.match(broken.join(), /^ESYNTAX: bad\.ts:1:/);
});
