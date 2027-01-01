import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { invokeFs } from '../src/core/fs-protocol.js';
import { buildImage } from '../src/core/image.js';
import { OverlayFS } from '../src/core/overlay-fs.js';
import { MemoryStore } from '../src/core/store-memory.js';
import { parseCommand } from '../src/dockerfile/build.js';
import { readProject } from '../src/folder/project.js';
import { cgiEnvironment, parseCgi } from '../src/wasi/cgi.js';
import { MemoryFs } from '../src/wasi/memory-fs.js';
import { concat, runProgram, startWasiServer } from '../src/wasi/server.js';
import { compileWasi } from '../src/wasi/wasi.js';

const load = async (path) => new Uint8Array(await readFile(new URL(path, import.meta.url)));
const bytes = (text) => new TextEncoder().encode(text);
const text = (body) => new TextDecoder().decode(body);

async function container(files) {
  const store = new MemoryStore();
  const { layers } = await buildImage(store, { ref: 'x', files });
  let onChange;
  const fs = await OverlayFS.open({ store, containerId: 'c', layerIds: layers, emit: (type, { path }) => onChange?.(path) });
  return {
    fs,
    watch: (listener) => { onChange = listener; },
    remote: async (method, ...args) => structuredClone(await invokeFs(fs, method, args)),
    changes: async () => (await store.listUpper('c')).map(({ path, type }) => (type === 'whiteout' ? `-${path}` : path)).sort(),
  };
}

async function run(args = []) {
  const { fs, remote, changes } = await container({
    '/app/hello.txt': 'hello', '/app/gone.txt': '', '/data/old/a.txt': 'A',
  });
  const files = new MemoryFs({ remote, onError: (path, error) => assert.fail(`${path} ${error}`) });
  await files.load();
  await files.save();
  assert.deepEqual(await changes(), []);
  const output = [];
  const result = runProgram({
    module: await compileWasi(await load('./fixtures/wasi-check.wasm')),
    args: ['check', ...args], env: { NAME: '花子' }, root: files.root, cwd: files.find('/app'), write: (fd, part) => output.push(part),
  });
  await files.save();
  return { ...result, output: text(concat(output)), fs, changes: await changes() };
}

test('Rustのプログラムから、ファイルや時計を使える', async () => {
  const { code, output, changes, fs } = await run();
  assert.equal(code, 0);
  assert.deepEqual(output.trim().split('\n'), [
    'args ["check"] Ok("花子")',
    'read Ok("hello") Ok("hello")',
    'outside Err(PermissionDenied)',
    'list 301 deep file-0299',
    'not empty Err(DirectoryNotEmpty)',
    'exists false true',
    'errors Err(NotADirectory) Err(IsADirectory) Err(AlreadyExists)',
    'edit 789 Ok("01ab45")',
    'copy Ok(5) Ok("hello")',
    'time true',
    'sleep true',
  ]);
  // 変わったものだけが残る。途中で作って消したものや /tmp は残らない
  assert.deepEqual(changes, ['-/app/gone.txt', '-/data/old', '/data/edit.txt', '/data/new', '/data/new/a.txt']);
  assert.equal(await fs.readFile('/data/edit.txt', 'utf-8'), '01ab45');
});

test('終了コードと、異常終了を伝える', async () => {
  assert.equal((await run(['exit'])).code, 3);
  const { code, message, output } = await run(['panic']);
  assert.equal(code, 134);
  assert.match(message, /異常終了/);
  assert.match(output, /panicked[^]*だめ/);
});

test('付属の例を、CGIのサーバーとして動かす', async () => {
  const { fs, remote, watch } = await container({ '/app/main.wasm': await load('../examples/wasi-api/main.wasm'), '/data/keep': '' });
  const logs = [];
  const server = await startWasiServer({
    entry: '/app/main.wasm', container: 'api', port: 8080, workdir: '/app', remote, log: (line) => logs.push(line),
  });
  watch((path) => server.onFileChange(path));
  const call = async (path, init) => {
    const response = await server.fetch(new Request(`http://api:8080${path}`, init));
    return [response.status, await response.text()];
  };
  // 同時に届いても、1つずつ順に動く
  assert.deepEqual(await Promise.all(['あ', 'い'].map((body) => call('/notes', { method: 'POST', body }))),
    [[201, '追加しました: あ\n'], [201, '追加しました: い\n']]);
  assert.equal(await fs.readFile('/data/notes.txt', 'utf-8'), 'あ\nい\n');
  await fs.writeFile('/data/notes.txt', '外から\n');
  assert.deepEqual(await call('/notes'), [200, '外から\n']);
  assert.equal((await call('/none'))[0], 404);
  await fs.rm('/data', { recursive: true });
  assert.equal((await call('/notes', { method: 'POST', body: 'x' }))[0], 500);
  assert.match(logs.join('\n'), /No such file[^]*main\.wasm が失敗しました（終了コード 1）/);
});

test('リクエストをCGIの環境変数に直す', () => {
  const env = cgiEnvironment({
    method: 'POST', path: '/a%20b', search: '?q=1', length: 3, container: 'api', port: 80,
    headers: new Headers({ 'content-type': 'text/x', 'x-my-id': '7', proxy: 'http://evil' }),
  });
  assert.deepEqual([env.PATH_INFO, env.REQUEST_URI, env.QUERY_STRING, env.CONTENT_TYPE, env.CONTENT_LENGTH, env.HTTP_X_MY_ID, env.HTTP_HOST],
    ['/a b', '/a%20b?q=1', 'q=1', 'text/x', '3', '7', 'api:80']);
  assert.equal(env.HTTP_PROXY, undefined);
});

test('CGIの出力を応答に直す', () => {
  const parse = (output) => {
    const reply = parseCgi(bytes(output));
    return reply && [reply.status, reply.headers, text(reply.body)];
  };
  assert.deepEqual(parse('Content-Type: a/b\r\nSet-Cookie: x\r\n\r\nbody\n\n'), [200, [['Content-Type', 'a/b'], ['Set-Cookie', 'x']], 'body\n\n']);
  assert.deepEqual(parse('Status: 404 Not Found\n\n'), [404, [], '']);
  assert.deepEqual(parse('Location: /x\n\n'), [302, [['Location', '/x']], '']);
  for (const output of ['hello\n', '', '\nbody', 'Content-Type: a/b\n', 'Status: abc\n\n']) assert.equal(parse(output), undefined, output);
});

test('動かせない .wasm は、理由を添えて断る', async () => {
  const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  const importing = (name) => new Uint8Array([...header, 1, 4, 1, 0x60, 0, 0, 2, name.length + 6, 1, name.length, ...bytes(name), 1, 0x66, 0, 0]);
  await assert.rejects(compileWasi(new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 0])), /WASI 0\.2/);
  await assert.rejects(compileWasi(importing('gojs')), /GOOS=wasip1/);
  await assert.rejects(compileWasi(importing('env')), /WASIにない機能を使っています（env）/);
  await assert.rejects(compileWasi(new Uint8Array(header)), /_start/);
  await assert.rejects(compileWasi(bytes('#!/bin/sh')), /動かせない/);
});

test('フォルダーと CMD から、.wasm のサーバーを見つける', async () => {
  assert.deepEqual(await readProject(new Map([['main.wasm', new File([], 'main.wasm')]])), { from: 'base', servers: { 8080: '/app/main.wasm' } });
  assert.equal(parseCommand(['/app.wasm']).file, '/app.wasm');
});
