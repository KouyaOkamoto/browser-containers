import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickName } from '../src/core/names.js';
import { readProject } from '../src/folder/project.js';
import { diffFiles, stampOf } from '../src/folder/scan.js';

const filesOf = (entries) => new Map(Object.entries(entries).map(([path, text]) => (
  [path, new File([text], path, { lastModified: 1 })])));

test('フォルダーの中身から、動かし方を決める', async () => {
  assert.deepEqual(await readProject(filesOf({ 'server.js': '', 'index.html': '' })),
    { from: 'base', servers: { 3000: '/app/server.js' } });
  assert.deepEqual(await readProject(filesOf({ 'index.html': '' })), { from: 'static', servers: {} });
  await assert.rejects(readProject(filesOf({ 'README.md': '' })), { code: 'ENOENTRY' });
  assert.deepEqual(await readProject(filesOf({
    'container.json': '{"servers":{"80":"./src/a.js"}}', 'src/a.js': '', 'server.js': '',
  })), { from: 'base', servers: { 80: '/app/src/a.js' }, env: {}, volumes: [] });
});

test('container.json の誤りを伝える', async () => {
  for (const [config, pattern] of [
    ['{', /container\.json/], ['null', /servers/], ['{"servers":{}}', /servers/],
    ['{"servers":{"0":"a.js"}}', /ポート/], ['{"servers":{"99999":"a.js"}}', /ポート/],
    ['{"servers":{"80":"a.js"},"env":["A=1"]}', /env は/], ['{"servers":{"80":"a.js"},"env":{"A":{}}}', /名前=値/],
    ['{"servers":{"80":"a.js"},"volumes":{"v":"/x"}}', /volumes は/], ['{"servers":{"80":"a.js"},"volumes":["v:/app"]}', /フォルダーの中身/],
    ['{"servers":{"80":"b.js"}}', /ファイルがありません/], ['{"servers":{"80":1}}', /ファイルがありません/],
  ]) await assert.rejects(readProject(filesOf({ 'container.json': config, 'a.js': '' })), pattern);
});

test('変更、追加、削除を見つける', () => {
  const before = filesOf({ a: '1', b: '1', c: '1' });
  const stamps = Object.fromEntries([...before].map(([path, file]) => [path, stampOf(file)]));
  assert.deepEqual(diffFiles(stamps, filesOf({ a: '1', b: '22', d: '1' })), { changed: ['b', 'd'], removed: ['c'] });
});

test('フォルダー名をコンテナ名にする', () => {
  assert.equal(pickName('My App', []), 'my-app');
  assert.equal(pickName('api', ['api', 'api-2']), 'api-3');
  assert.equal(pickName('日本語', []), 'app');
});
