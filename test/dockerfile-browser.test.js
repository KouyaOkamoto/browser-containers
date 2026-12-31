// Dockerfileからの build を、付属の例（examples/dockerfile）を使って実際のChromiumで試す。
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
const gone = (name) => page.locator('.flow-node').filter({ hasText: name }).waitFor({ state: 'detached' });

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

test('Dockerfileから作って動かし、変えた行から後だけを作り直す', async () => {
  const requests = await fakeCdn();
  await save(example);
  await type('build -t hello .');
  await printed('hello を作りました');
  assert.ok((await output()).includes('[4/8] RUN npm install\n入れました: hono@4.1.0'), (await output()).join('\n'));
  await type('run --name h1 hello:latest');
  await responds('/@h1/3000/', 'こんにちは\n');
  await type('exec h1 pwd');
  await printed('/app');
  await type('history hello');
  await printed('CREATED BY');

  // npm install の後に COPY したソースが、別の入口を使っても動く。フォルダーは選び直さない
  const count = requests.length;
  await save({ 'src/server.js': example['src/server.js'].replace("'hono';", "'hono';\nimport { extra } from 'hono/extra';").replace('GREETING}', 'GREETING}${extra}') });
  await page.evaluate(() => { window.showDirectoryPicker = () => { throw new Error('選び直しになった'); }; });
  await type('build -t hello');
  await printed('入口を追加');
  await page.locator('.terminal-output').getByText('hello を作りました').nth(1).waitFor();
  const lines = await output();
  assert.ok(lines.includes('[4/8] RUN npm install　CACHED') && lines.includes('[5/8] COPY src ./src'), lines.join('\n'));
  assert.deepEqual(requests.slice(count), ['hono@4.1.0/extra/+esm']);
  await type('run --name h2 -e GREETING=hi hello');
  await responds('/@h2/3000/', 'hiextra!\n');
  assert.equal(await get('/@h1/3000/'), 'こんにちは\n'); // 前に作ったコンテナは変わらない

  await type('exec h2 rm /etc/motd');
  await type('exec h2 sh -c "echo 1 > new.txt && echo 2 > package.json"');
  await type('diff h2');
  await printed('A /app/new.txt\nC /app/package.json\nD /etc/motd');
});

test('イメージに名前を付け、消せる。付属のものは守る', async () => {
  await save({ Dockerfile: 'FROM static\nCOPY index.html /app/', 'index.html': '<h1>v1</h1>' });
  await type('build -t site:v1');
  await printed('site:v1 を作りました');
  await type('tag site:v1 site');
  await type('run --name s site');
  await page.locator('.flow-title').getByText('s', { exact: true }).waitFor();
  assert.match(await get('/@s/8080/'), /<h1>v1/);
  await type('rmi site');
  await printed('使っているコンテナがある', 'error');
  await type('rm -f s');
  await page.locator('.flow-title').getByText('s', { exact: true }).waitFor({ state: 'detached' });
  await type('rmi site');
  await type('rmi site:v1');
  await printed('使われなくなったレイヤー1枚も消しました');
  await type('run site');
  await printed('イメージがありません: site（', 'error');
  for (const line of ['rmi base', 'build -t api', 'tag web api', 'commit web base']) {
    await type(line);
    await page.locator('.terminal-output .error').getByText('付属のイメージ').last().waitFor();
  }
  await type('build -t bad');
  await printed('bad を作りました');
  await save({ Dockerfile: 'FROM node:20', 'index.html': null });
  await type('build -t bad');
  await printed('Dockerfile の1行目: FROM node:20', 'error');
  await type('open');
  await printed('build -t 名前', 'error');
});

test('ComposeでDockerfileを使い、動いているプロジェクトだけを対象にする', async () => {
  const project = { 'compose.yaml': 'services:\n  api: { build: ./api }\n', 'api/Dockerfile': 'FROM base\nCOPY a.js /a.js\nCMD a.js', 'api/a.js': 'export default { fetch: () => new Response("one") };' };
  await save(project);
  await type('open');
  await printed('hello-api　作成しました');
  await responds('/@hello-api/3000/', 'one');
  await type('compose up');
  await printed('hello-api　そのまま');
  await save({ 'api/a.js': project['api/a.js'].replace('one', 'two') });
  await type('compose up');
  await printed('hello-api　設定が変わったので作り直しました');
  await responds('/@hello-api/3000/', 'two');

  await page.evaluate(() => { window.folder = 'second'; });
  await save(project);
  await type('open');
  await printed('second-api　作成しました');
  await type('compose down');
  await printed('プロジェクトが複数あります', 'error');
  await type('compose -p hello down');
  await gone('hello-api');
  await type('compose logs'); // 残っているのは1つなので、選ばなくてよい
  await printed('api   |');
  await type('compose -p second forget');
  await printed('コンテナが残っています', 'error');
  await type('compose down');
  await gone('second-api');
  await type('compose -p second forget');
  await printed('一覧から外しました');
  await type('compose up');
  await printed('hello-api　作成しました');
});
