// 教材ページ（1画面表示）の実験を、実際のChromiumで順に試す。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { startServer } from '../dev-server.js';

const { chromium } = createRequire(import.meta.url)('playwright');

let server, browser, context, page, origin;
const errors = [];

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
  errors.length = 0;
  context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(8000);
  context.on('weberror', (error) => errors.push(error.error()));
  page = await context.newPage();
});
afterEach(async () => {
  await context.close();
  assert.deepEqual(errors, []);
});

const open = async () => {
  await page.goto(`${origin}/playground.html`);
  await page.locator('html[data-ready=true]').waitFor();
};
const experiment = (title) => page.getByRole('button', { name: title }).click();
const step = (text) => page.locator('#steps li').filter({ hasText: text }).first().waitFor();
const upper = (name) => page.locator(`.layer-column[data-container=${name}] .upper`);
const shared = () => page.locator('.layer.shared');
const state = (name, text) => page.locator(`#containers [data-container=${name}]`).getByText(text, { exact: true }).waitFor();

test('通信の図: 送信元と、入れ子の順番が分かる', async () => {
  await open();
  await experiment('web の画面を開く');
  await page.frameLocator('#screen iframe').getByRole('heading', { name: 'ユーザー一覧' }).waitFor();
  await step('ブラウザ → api:3000　GET /users');
  await experiment('人数を聞く');
  await step('web:8080 → ブラウザ　200');
  await page.waitForFunction(() => document.querySelector('#steps').children.length === 8);
  const steps = (await page.locator('#steps li').allTextContents()).slice(0, 4).reverse();
  assert.deepEqual(steps.map((s) => s.replace(/　\d+ms$/, '')), [
    'ブラウザ → web:8080　GET /user-count',
    'web:8080 → api:3000　GET /users',
    'api:3000 → web:8080　200',
    'web:8080 → ブラウザ　200',
  ]);
});

test('レイヤーの図: copy-upとwhiteoutが反映され、共有レイヤーは変わらない', async () => {
  await open();
  await experiment('api にユーザーを追加する');
  await upper('api').locator('[data-path="/data/users.json"]').waitFor();
  await experiment('api の /etc/motd を書き換える');
  await upper('api').locator('[data-path="/etc/motd"].visible').waitFor();
  await shared().getByText('api からは上書きされて見えない').waitFor();
  await shared().getByRole('button', { name: '/etc/motd' }).click();
  await page.locator('#file-body').getByText('ベースレイヤーから').waitFor();
  await experiment('web から見た /etc/motd を読む');
  await page.locator('#response').getByText('ベースレイヤーから').waitFor();
  await experiment('api の /etc/motd を消す');
  await upper('api').locator('[data-path="/etc/motd"].marker').waitFor();
  await shared().getByText('api からは削除されて見えない').waitFor();
  assert.equal(await upper('web').locator('li').count(), 0);
});

test('停止したapiへの通信はService Workerで止まり、再開するとデータが戻る', async () => {
  await open();
  await experiment('api にユーザーを追加する');
  await upper('api').locator('[data-path="/data/users.json"]').waitFor();
  await experiment('api を止める');
  await state('api', '停止');
  await experiment('人数を聞く');
  await step('web:8080 → Service Worker　GET /users');
  await step('Service Worker → web:8080　502（not-running）');
  await page.locator('#containers [data-container=api]').getByText('start').click();
  await state('api', '実行中');
  await experiment('人数を聞く');
  await page.locator('#response').getByText('{"count":1}').waitFor();
  // 作り直すと、データは消える
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByText('最初からやり直す').click();
  await upper('api').getByText('まだ何も書かれていません').waitFor();
  await state('api', '実行中');
});

test('別のタブで動いているコンテナも図に出て、このタブに移せる', async () => {
  const manager = await context.newPage();
  await manager.goto(origin);
  await manager.locator('html[data-ready=true]').waitFor();
  const [tab] = await Promise.all([
    context.waitForEvent('page'), manager.locator('#run button').click(),
  ]);
  await tab.locator('#state[data-state=running]').waitFor();
  await open();
  await state('api', '別のタブで実行中');
  await experiment('api にユーザーを追加する');
  await upper('api').locator('[data-path="/data/users.json"]').waitFor();
  await Promise.all([tab.waitForEvent('close'), page.getByText('このタブに移す').click()]);
  await state('api', '実行中');
  await experiment('人数を聞く');
  await page.locator('#response').getByText('{"count":1}').waitFor();
});
