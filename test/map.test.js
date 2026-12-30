// 既定の画面（図とターミナル）を、実際のChromiumで試す。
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
  await page.goto(origin);
  await page.locator('html[data-ready=true]').waitFor();
};
const input = () => page.getByLabel('コマンド');
const type = async (line) => {
  await input().fill(line);
  await input().press('Enter');
};
const printed = (text, kind = 'result') => (
  page.locator(`#terminal-output .${kind}`).filter({ hasText: text }).last().waitFor()
);
const step = (text) => page.locator('#steps li').filter({ hasText: text }).first().waitFor({ state: 'attached' });
const node = (name) => page.locator('.flow-node').filter({ has: page.locator('text.flow-title').getByText(name, { exact: true }) });
const running = (name) => page.locator('.flow-node:not(.stopped)').filter({ has: page.locator('text.flow-title').getByText(name, { exact: true }) }).waitFor();
const stopped = (name) => page.locator('.flow-node.stopped').filter({ has: page.locator('text.flow-title').getByText(name, { exact: true }) }).waitFor();

async function runInOwnTab(name) {
  const manager = await context.newPage();
  await manager.goto(`${origin}/manager.html`);
  await manager.locator('html[data-ready=true]').waitFor();
  await manager.locator('#run select').selectOption(name);
  const [tab] = await Promise.all([context.waitForEvent('page'), manager.locator('#run button').click()]);
  await tab.locator('#state[data-state=running]').waitFor();
  return tab;
}

test('最初は図と入力欄だけが見え、結果は打ったときに出る', async () => {
  await open();
  await running('web');
  await running('api');
  const panel = page.locator('#terminal-panel');
  assert.equal(await panel.isVisible(), false);
  await type('ps');
  await printed('CONTAINER ID');
  await input().press('Escape');
  assert.equal(await panel.isVisible(), false);
  await type('exec api cat /none');
  await printed('ENOENT', 'error');
  await input().press('ArrowUp');
  assert.equal(await input().inputValue(), 'exec api cat /none');
  await page.getByRole('button', { name: '結果を閉じる' }).click();
  assert.equal(await panel.isVisible(), false);
});

test('通信の送信元と、入れ子の順番が分かる', async () => {
  await open();
  await type('curl http://web:8080/user-count');
  await printed('{"count":0}');
  await step('web:8080 → ブラウザ　200');
  const steps = (await page.locator('#steps li').allTextContents()).reverse();
  assert.deepEqual(steps.map((s) => s.replace(/　\d+ms$/, '')), [
    'ブラウザ → web:8080　GET /user-count',
    'web:8080 → api:3000　GET /users',
    'api:3000 → web:8080　200',
    'web:8080 → ブラウザ　200',
  ]);
});

test('ポートを押すと、そのサーバーの画面が開く', async () => {
  await open();
  const [site] = await Promise.all([context.waitForEvent('page'), node('web').getByText(':8080').click()]);
  await site.getByRole('heading', { name: 'ユーザー一覧' }).waitFor();
  await step('ブラウザ → api:3000　GET /users');
});

test('停止したコンテナへの通信はService Workerで止まり、再開するとデータが戻る', async () => {
  await open();
  await type(`curl -d '{"name":"Alice"}' http://api:3000/users`);
  await printed('"id":1');
  await type('stop api');
  await stopped('api');
  await type('curl -i http://web:8080/user-count');
  await printed('HTTP 502');
  await step('web:8080 → Service Worker　GET /users');
  await step('Service Worker → web:8080　502（not-running）');
  await type('exec api ls');
  await printed('実行中ではありません', 'error');
  await type('start api');
  await running('api');
  await type('curl http://web:8080/user-count');
  await printed('{"count":1}');
});

test('コンテナを増やし、commitから作り直し、すべて消せる', async () => {
  await open();
  await type('run --name api2 api');
  await running('api2');
  await type('exec api2 sh -c "echo from-api2 > /etc/motd"');
  await type('commit api2 api:v2');
  await type('rm -f api2');
  await node('api2').waitFor({ state: 'detached' });
  await type('run api:v2');
  await type('curl http://api-v2:3000/motd');
  await printed('from-api2');
  await type('rm -f web api api-v2');
  await node('api-v2').waitFor({ state: 'detached' });
  await node('web').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.flow-node').count(), 2);
});

test('開き直すと、動いていたコンテナだけが再開する', async () => {
  await open();
  await type('run --name extra api');
  await running('extra');
  await type('stop web');
  await stopped('web');
  await type('run --name a-very-long-container-name api');
  await running('a-very-long-c…');
  await type('rm -f a-very-long-container-name');
  await type('rm -f api');
  await node('api').waitFor({ state: 'detached' });
  await open();
  await running('extra');
  await stopped('web');
  assert.equal(await node('api').count(), 0);
});

test('別のタブで動いているコンテナも図に出て、操作できる', async () => {
  const tab = await runInOwnTab('api');
  await open();
  await running('api');
  assert.equal(tab.isClosed(), false);
  await type('exec api ls /app');
  await printed('users.js');
  await Promise.all([tab.waitForEvent('close'), type('stop api')]);
  await stopped('api');
  await type('start api');
  await running('api');
});
