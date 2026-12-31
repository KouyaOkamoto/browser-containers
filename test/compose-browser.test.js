// Composeを、付属の例（examples/memo）を使って実際のChromiumで試す。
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
      (await navigator.storage.getDirectory()).getDirectoryHandle(window.folder ?? 'memo', { create: true }));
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

const FILES = ['compose.yaml', 'api/server.js', 'web/index.html', 'web/main.js'];
const example = Object.fromEntries(await Promise.all(FILES.map(async (path) => (
  [path, await readFile(new URL(`../examples/memo/${path}`, import.meta.url), 'utf-8')]))));
const post = (path, body) => page.evaluate(async ([url, text]) => (await fetch(url, { method: 'POST', body: text })).text(), [path, body]);
const last = () => session().locator('.terminal-output > *').last().textContent();
const gone = (name) => page.locator('.flow-node').filter({ hasText: name }).waitFor({ state: 'detached' });

test('open でまとめて起動し、画面からサービス名でAPIを呼べる', async () => {
  await save(example);
  await type('compose up'); // まだ何もなければ、フォルダーを選ぶ
  await printed('memo-api　作成しました\nmemo-web　作成しました');
  const site = await context.newPage();
  await site.goto(`${origin}/@memo-web/8080/`);
  await site.getByRole('heading', { name: 'こんにちは' }).waitFor();
  await site.getByLabel('メモ').fill('牛乳');
  await site.getByRole('button', { name: '追加' }).click();
  await site.getByRole('listitem').getByText('牛乳').waitFor();
  // 付属の api ではなく、同じプロジェクトの api に届いている
  assert.equal(await get('/@memo-api/3000/memos'), '["牛乳"]');
  assert.equal(await get('/@api/3000/users'), '[]');
  // 画面の中のリンクで移っても、開き直しても、同じコンテナのまま
  await site.evaluate(() => { document.body.innerHTML = '<a href="/@api/3000/greeting">x</a>'; });
  await site.getByText('x').click();
  await site.waitForURL(`${origin}/@memo-api/3000/greeting`);
  await page.locator('.flow-title').getByText('memo-web').waitFor();

  await type('exec memo-web curl http://api:3000/greeting');
  await printed('こんにちは');
  await type('compose ps');
  await printed('SERVICE');
  assert.match(await last(), /SERVICE.*\napi\s+memo-api\s+Up\s+3000\nweb\s+memo-web\s+Up\s+8080/);
  await type('compose stop web');
  await page.locator('.flow-node.stopped .flow-title').getByText('memo-web').waitFor();
  await type('compose ls');
  await printed('1/2 Up');
  await type('compose logs none');
  await printed('サービスのコンテナがありません', 'error');
});

test('up のやり直しでは変わったものだけを作り直し、down してもデータは残る', async () => {
  await save(example);
  await type('open');
  await printed('memo-web　作成しました');
  await post('/@memo-api/3000/memos', 'a');
  await type('compose up -d');
  await printed('memo-api　そのまま\nmemo-web　そのまま');
  // コードの変更は、up しなくても反映される
  await save({ 'api/server.js': example['api/server.js'].replace('env.GREETING', 'env.GREETING + "!"') });
  await responds('/@memo-api/3000/greeting', 'こんにちは!');
  await save({ 'compose.yaml': example['compose.yaml'].replace('こんにちは', 'やあ') });
  await type('compose up');
  await printed('memo-api　設定が変わったので作り直しました\nmemo-web　そのまま');
  await responds('/@memo-api/3000/greeting', 'やあ!');

  await type('compose down');
  await printed('を削除しました');
  await gone('memo-api');
  // 開き直しても、選び直さずに起動できる
  await open();
  await page.evaluate(() => { window.showDirectoryPicker = () => { throw new Error('選び直しになった'); }; });
  await type('compose up');
  await printed('memo-web　作成しました');
  await responds('/@memo-api/3000/memos', '["a"]');
  await type('volume create other');
  await type('compose down -v');
  await printed('ボリューム memo_data');
  await type('volume ls');
  await printed('VOLUME NAME');
  assert.match(await last(), /^VOLUME NAME.*\nother\s+-$/);
});

test('設定に誤りがあれば、何も変えずに伝える', async () => {
  await save({ ...example, 'compose.yaml': `${example['compose.yaml']}\n  : [` });
  await type('open');
  await printed('compose.yaml: ', 'error');
  await type('compose ls');
  await printed('NAME');
  assert.equal(await last(), 'NAME   STATUS');
  await save({ 'compose.yaml': 'services:\n  api: { build: ./api }\n  db: { image: postgres }\n' });
  await type('open');
  await printed('Docker Hubのイメージは使えません', 'error');
  await save({ 'compose.yaml': 'services:\n  api: { build: ./nothing }\n' });
  await type('open');
  await printed('api: フォルダーがありません: nothing', 'error');
  assert.equal(await page.locator('.flow-node').filter({ hasText: 'memo' }).count(), 0);
});

test('2つのプロジェクトのサービス名は混ざらず、サーバーからは http://名前 で呼べる', async () => {
  const project = (text) => ({
    'compose.yaml': 'services:\n  front: { build: front, depends_on: [back] }\n  back: { build: back, ports: ["80:80"] }\n',
    'front/server.js': `export default { fetch: async (request) => {
      if (request.method === 'HEAD') return new Response(null, { status: 204 });
      const own = (await fetch('http://localhost:3000/', { method: 'HEAD' })).status;
      return new Response(await (await fetch(new Request('http://back:3000/', { method: 'POST', body: '${text}' }))).text() + own);
    } };`,
    'back/server.js': "export default { fetch: async (request, { container }) => new Response(container + await request.text()) };",
  });
  await save(project('1'));
  await type('open');
  await printed('memo-front　作成しました');
  await printed('読み飛ばした項目: ports');
  await page.evaluate(() => { window.folder = 'Second'; });
  await save(project('2'));
  await type('open');
  await printed('second-front　作成しました');
  await responds('/@memo-front/3000/', 'memo-back1204');
  await responds('/@second-front/3000/', 'second-back2204');
  await type('compose up');
  await printed('プロジェクトが複数あります', 'error');
  await type('compose -p second down');
  await gone('second-front');
  await responds('/@memo-front/3000/', 'memo-back1204');
  // 設定から消したサービスは、残っていることを知らせる
  await page.evaluate(() => { window.folder = 'memo'; });
  await save({ 'compose.yaml': 'services:\n  back: { build: back }\n' });
  await type('compose -p memo up');
  await printed('設定から消えたコンテナが残っています: memo-front');
});
