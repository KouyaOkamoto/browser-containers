// WASIのプログラムを、実際のChromiumで試す。
// 選択画面は自動操作できないため、本物のハンドルを持つOPFSのフォルダーを選んだことにする。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { startServer } from '../dev-server.js';

const { chromium } = createRequire(import.meta.url)('playwright');

let server, browser, context, page, origin;

before(async () => {
  server = await startServer();
  origin = `http://localhost:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});
beforeEach(async () => {
  context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(20000);
  await context.addInitScript(() => {
    window.showDirectoryPicker = async () => (
      (await navigator.storage.getDirectory()).getDirectoryHandle(window.folder ?? 'hello', { create: true }));
  });
  page = await context.newPage();
  await open();
});
afterEach(() => context.close());

const open = async () => {
  await page.goto(origin);
  await page.locator('html[data-ready=true]').waitFor();
};
/** { パス: 中身 }。中身が null なら消す。.wasm は { base64 } で渡す。 */
const save = (files) => page.evaluate(async (entries) => {
  const root = await showDirectoryPicker();
  for (const [path, text] of Object.entries(entries)) {
    const parts = path.split('/');
    const name = parts.pop();
    let directory = root;
    for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
    if (text === null) {
      await directory.removeEntry(name, { recursive: true });
      continue;
    }
    const writable = await (await directory.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text.base64 ? Uint8Array.from(atob(text.base64), (c) => c.charCodeAt(0)) : text);
    await writable.close();
  }
}, files);
const session = () => page.locator('.terminal-session:not([hidden])');
const type = async (line) => {
  await session().locator('input').fill(line);
  await session().locator('input').press('Enter');
};
const printed = (text, kind = 'result') => (
  session().locator(`.terminal-output .${kind}`).filter({ hasText: text }).last().waitFor());
const get = (path) => page.evaluate(async (url) => (await fetch(url)).text(), path);
// waitForFunction は非同期の条件を待たずに通過するため、自前で繰り返す
async function responds(path, expected) {
  let actual;
  for (const deadline = Date.now() + 20000; Date.now() < deadline;) {
    actual = await get(path);
    if (actual === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(actual, expected);
}

const binary = async (path) => ({ base64: (await readFile(new URL(path, import.meta.url))).toString('base64') });
const api = () => binary('../examples/wasi-api/main.wasm');
const check = () => binary('./fixtures/wasi-check.wasm');

test('フォルダーの main.wasm を、サーバーとして動かす', async () => {
  await save({ 'main.wasm': await api(), 'container.json': '{"servers":{"8080":"main.wasm"},"volumes":["notes:/data"]}' });
  await type('open');
  await printed('hello を起動しました（:8080');
  await responds('/@hello/8080/', 'メモのAPIです。/notes を見てください\n');
  await type('curl -X POST -d やあ http://hello:8080/notes');
  await printed('追加しました: やあ');
  await type('exec hello cat /data/notes.txt');
  await printed('やあ');
  await type('diff hello');
  await printed('A /data'); // 作られるのはボリュームの置き場所だけ。中身はイメージの側に残らない

  await save({ 'main.wasm': 'broken' });
  await printed('動かせない .wasm です', 'error');
});

test('Dockerfileで作り、コンテナの中でコマンドとして動かす', async () => {
  await save({
    Dockerfile: 'FROM scratch\nCOPY main.wasm /\nWORKDIR /app\nCOPY check.wasm hello.txt gone.txt ./\nCOPY a.txt /data/old/\nCMD ["/main.wasm"]\nEXPOSE 8080',
    'main.wasm': await api(), 'check.wasm': await check(), 'hello.txt': 'hello', 'gone.txt': '', 'a.txt': 'A',
  });
  await type('build -t w');
  await printed('w を作りました');
  await type('run --name w -e NAME=taro w');
  await responds('/@w/8080/none', 'ありません\n');
  await type('exec w ./check.wasm exit');
  await printed('args ["./check.wasm", "exit"] Ok("taro")', 'error');
  await printed('sleep true', 'error');
  await printed('（終了コード 3）', 'error');
  await type('diff w');
  await printed('D /app/gone.txt\nA /data/edit.txt\nA /data/new\nA /data/new/a.txt\nD /data/old');
  await type('exec w ./none.wasm');
  await printed('見つかりません: /app/none.wasm', 'error');
});
