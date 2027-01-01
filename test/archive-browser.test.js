// save と load を、2人の別々のブラウザに見立てて、実際のChromiumで試す。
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
  context.setDefaultTimeout(8000);
  await context.addInitScript(() => {
    window.showDirectoryPicker = async () => (
      (await navigator.storage.getDirectory()).getDirectoryHandle(window.folder ?? 'hello', { create: true }));
  });
  page = await context.newPage();
  await open();
});
/** 何も持っていない、別の人のブラウザに切り替える。 */
async function switchToAnother() {
  await context.close();
  context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(8000);
  page = await context.newPage();
  await open();
}
/** 次の load で選ばれるファイルを決める。null なら、選ばずに閉じる。 */
const choose = (bytes) => page.evaluate((base64) => {
  window.showOpenFilePicker = async () => {
    if (base64 === null) throw new DOMException('', 'AbortError');
    const body = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return [{ getFile: async () => new File([body], 'x.tar') }];
  };
}, bytes && bytes.toString('base64'));
async function download(line) {
  const [file] = await Promise.all([page.waitForEvent('download'), type(line)]);
  return { name: file.suggestedFilename(), body: await readFile(await file.path()) };
}
afterEach(() => context.close());

const open = async () => {
  await page.goto(origin);
  await page.locator('html[data-ready=true]').waitFor();
};
/** { パス: 中身 }。中身が null なら消す。 */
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
    await writable.write(text);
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
  for (const deadline = Date.now() + 8000; Date.now() < deadline;) {
    actual = await get(path);
    if (actual === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(actual, expected);
}

const FILES = ['Dockerfile', 'package.json', 'src/server.js'];
const example = Object.fromEntries(await Promise.all(FILES.map(async (path) => (
  [path, await readFile(new URL(`../examples/dockerfile/${path}`, import.meta.url), 'utf-8')]))));
const output = () => session().locator('.terminal-output > *').allTextContents();

// 実際のjsDelivrの代わりに、同じ形の応答を返す
async function fakeCdn() {
  const requests = [];
  const responses = {
    'hono@^4.0.0/package.json': '{"version":"4.1.0"}',
    'hono@4.1.0/+esm': 'export class Hono { get(path, handler) { this.fetch = () => handler({ text: (t) => new Response(t) }); } }',
    'hono@4.1.0/extra/+esm': 'export const extra = "extra!"',
  };
  await context.route('https://cdn.jsdelivr.net/npm/**', (route) => {
    const path = decodeURIComponent(route.request().url().split('/npm/')[1]);
    requests.push(path);
    route.fulfill({
      status: path in responses ? 200 : 404,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'text/javascript' },
      body: responses[path] ?? 'not found',
    });
  });
  return requests;
}

test('作ったイメージを渡すと、別のブラウザで通信せずに動く', async () => {
  await fakeCdn();
  await save(example);
  await type('build -t hello');
  await printed('hello を作りました');
  const { name, body } = await download('docker save hello:latest -o hello.tar');
  assert.equal(name, 'hello.tar');
  await printed('hello.tar（');

  await switchToAnother();
  const outside = [];
  await context.route(/jsdelivr/, (route) => { outside.push(route.request().url()); route.abort(); });
  await choose(null);
  await type('load');
  await printed('キャンセルしました');
  await choose(body);
  await type('load');
  // base のレイヤーは、受け取る側にもある
  await printed('hello を読み込みました（レイヤー5枚、うち新しいもの4枚）');
  await type('run --name h hello');
  await responds('/@h/3000/', 'こんにちは\n');
  await type('history hello');
  await printed('RUN npm install');
  await choose(body);
  await type('load');
  await printed('hello は、同じものがすでにあります');
  assert.deepEqual(outside, []);
});

test('コンテナは commit してから渡す', async () => {
  await type('exec web sh -c "echo work > /app/note.txt"');
  await type('run --name box base');
  await type('save box');
  await printed('先に commit box', 'error');
  await type('commit web class/work:v1');
  const { name, body } = await download('save class/work:v1 web');
  assert.equal(name, 'class-work-v1.tar');
  for (const [line, message] of [['save web > a.tar', 'save -o'], ['load < a.tar', 'load とだけ'], ['load -i a.tar', 'load とだけ'], ['save -o a/b.tar web', '名前だけ'], ['save none', 'イメージがありません']]) {
    await type(line);
    await printed(message, 'error');
  }

  await switchToAnother();
  await choose(body);
  await type('load');
  await printed('class/work:v1 を読み込みました');
  await printed('web は、同じものがすでにあります');
  await type('run --name w class/work:v1');
  await page.locator('.flow-title').getByText('w', { exact: true }).waitFor();
  await type('exec w cat /app/note.txt');
  await printed('work');
  await choose(body.subarray(0, 2000));
  await type('load');
  await printed('壊れています', 'error');
});
