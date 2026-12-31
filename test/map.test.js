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
const session = () => page.locator('.terminal-session:not([hidden])');
const input = () => session().locator('input');
const type = async (line) => {
  await input().fill(line);
  await input().press('Enter');
};
const printed = (text, kind = 'result') => (
  session().locator(`.terminal-output .${kind}`).filter({ hasText: text }).last().waitFor()
);
const step = (text) => page.locator('#steps li').filter({ hasText: text }).first().waitFor({ state: 'attached' });
const tab = (name) => page.getByRole('tab', { name, exact: true });
const enter = async (name) => {
  await page.getByRole('button', { name: `${name} のターミナルを開く` }).click();
  await session().getByText(`${name}:/$`).first().waitFor();
};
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

test('コンテナを押すと中に入れ、タブごとに状態が分かれる', async () => {
  await open();
  assert.equal(await page.getByRole('tab').count(), 1);
  await type('ps');
  await printed('CONTAINER ID');
  await enter('api');
  await type('cd app');
  await type('ls');
  await printed('users.js');
  await input().fill('入力の途中');
  await enter('web');
  await type('ls app');
  await printed('index.html');
  await tab('api').click();
  await session().locator('.terminal-prompt').getByText('api:/app$').waitFor();
  assert.equal(await input().inputValue(), '入力の途中');
  assert.equal(await session().getByText('index.html').count(), 0);
  // もう一度押しても、タブは増えない
  await page.getByRole('button', { name: 'web のターミナルを開く' }).click();
  assert.equal(await page.getByRole('tab').count(), 3);
  await type('nothing');
  await printed('nothing はありません', 'error');
  await input().press('ArrowUp');
  assert.equal(await input().inputValue(), 'nothing');
  await type('exit');
  await tab('web').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'api のタブを閉じる' }).click();
  await printed('CONTAINER ID'); // ブラウザのタブに戻る
});

test('コンテナの中からの通信は、そのコンテナから出る', async () => {
  await open();
  await enter('api');
  await type('curl http://web:8080/user-count');
  await printed('{"count":0}');
  await type('curl http://localhost:3001/');
  await printed('"port":3001');
  await step('api → web:8080　GET /user-count');
  await step('web:8080 → api　200');
  await step('api → api:3001　GET /');
});

const post = (container, name) => page.evaluate(async ([url, body]) => (await fetch(url, { method: 'POST', body })).status,
  [`/@${container}/3000/users`, JSON.stringify({ name })]);

test('ボリュームのデータは、コンテナを消しても残る', async () => {
  await open();
  await type('run --name first -v users:/data api');
  await running('first');
  assert.equal(await post('first', 'Alice'), 201);
  await type('volume rm users');
  await printed('使っているコンテナがある', 'error');
  await type('rm -f first');
  await node('first').waitFor({ state: 'detached' });

  await type('run --name second -v users:/data api');
  await running('second');
  await type('curl http://second:3000/users');
  await printed('[{"id":1,"name":"Alice"}]');
  await type('inspect second');
  await printed('"Volume": "users"');
  await type('volume inspect users');
  await printed('"/users.json"');
  await type('commit second frozen'); // ボリュームの中身は、イメージに入らない
  await type('run --name third frozen');
  await running('third');
  await type('curl http://third:3000/users');
  await printed('[]');
  await type('rm -f second');
  await node('second').waitFor({ state: 'detached' });
  await type('volume rm users');
  await type('volume ls');
  await printed('VOLUME NAME');
  assert.doesNotMatch(await session().locator('.result').last().textContent(), /users/);
});

test('別々のタブのコンテナが、同じボリュームに同時に書いても失われない', async () => {
  await open();
  for (const name of ['x', 'y']) {
    await type(`run --name ${name} -v shared:/log api`);
    await running(name);
  }
  await type('stop y');
  await stopped('y');
  const id = await page.evaluate(async () => {
    const { IdbStore } = await import('/src/core/store-idb.js');
    return (await (await IdbStore.open()).findContainer('y')).id;
  });
  const other = await context.newPage();
  await other.goto(`${origin}/container.html?id=${id}`);
  await other.locator('#state[data-state=running]').waitFor();
  const size = await page.evaluate(async () => {
    const { Engine } = await import('/src/engine.js');
    const { IdbStore } = await import('/src/core/store-idb.js');
    const engine = new Engine(await IdbStore.open());
    const ids = (await engine.ps()).filter((c) => ['x', 'y'].includes(c.name)).map((c) => c.id);
    await Promise.all(Array.from({ length: 60 }, (_, i) => engine.fs(ids[i % 2], 'appendFile', '/log/all', 'x')));
    return (await engine.fs(ids[0], 'stat', '/log/all')).size;
  });
  assert.equal(size, 60);
  await other.locator('#files').getByText('ボリューム（shared）').waitFor();
});

test('以前の版で作ったデータを、そのまま使える', async () => {
  await page.goto(`${origin}/package.json`);
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('browser-containers', 1);
    request.onerror = reject;
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of ['blobs', 'upper', 'upperBodies']) db.createObjectStore(name);
      db.createObjectStore('layers', { keyPath: 'id' });
      db.createObjectStore('images', { keyPath: 'ref' });
      const containers = db.createObjectStore('containers', { keyPath: 'id' });
      containers.createIndex('name', 'name', { unique: true });
      containers.add({ id: 'old1', name: 'old', image: 'api', layers: [], servers: {}, created: 1 });
    };
    request.onsuccess = () => { request.result.close(); resolve(); };
  }));
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('browser-containers-folders', 1);
    request.onerror = reject;
    request.onupgradeneeded = () => request.result.createObjectStore('links', { keyPath: 'id' });
    request.onsuccess = () => { request.result.close(); resolve(); };
  }));
  await open();
  await type('start old');
  await running('old');
  await type('exec old env');
  await type('inspect old');
  await printed('"Mounts": []');
  await type('volume create v');
  await type('volume ls');
  await printed('VOLUME NAME');
});

test('コンテナを止めるとタブに反映され、消すとタブも閉じる', async () => {
  await open();
  await enter('api');
  await tab('ブラウザ').click();
  await type('stop api');
  await page.locator('.terminal-tab.stopped').getByText('api').waitFor();
  await tab('api').click();
  await type('curl http://web:8080/');
  await printed('実行中ではありません', 'error');
  // 停止中に開き直したタブも、停止中と分かる
  await type('exit');
  await tab('api').waitFor({ state: 'detached' });
  await enter('api');
  await page.locator('.terminal-tab.stopped').getByText('api').waitFor();
  await tab('ブラウザ').click();
  await type('start api');
  await running('api');
  await type('exec -it api sh');
  await page.getByRole('tab', { name: 'api', selected: true }).waitFor();
  await type('ls');
  await printed('app');
  await tab('ブラウザ').click();
  await type('rm -f api');
  await tab('api').waitFor({ state: 'detached' });
});

test('境目をドラッグとキーで動かせ、高さを覚える', async () => {
  await open();
  const height = () => page.locator('#terminal').evaluate((e) => e.offsetHeight);
  const separator = page.getByRole('separator');
  const before = await height();
  const box = await separator.boundingBox();
  await page.mouse.move(300, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(300, box.y + box.height / 2 - 120, { steps: 4 });
  await page.mouse.up();
  assert.equal(await height(), before + 120);
  await separator.press('ArrowDown');
  assert.equal(await height(), before + 96);
  await open();
  assert.equal(await height(), before + 96);
  // 端まで動かしても、図とターミナルの両方が残る
  await separator.focus();
  for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowUp');
  assert.ok(await page.locator('#map').evaluate((e) => e.offsetHeight) > 100);
  for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowDown');
  assert.ok(await height() >= 90);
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
  const ownTab = await runInOwnTab('api');
  await open();
  await running('api');
  assert.equal(ownTab.isClosed(), false);
  await type('exec api ls /app');
  await printed('users.js');
  await Promise.all([ownTab.waitForEvent('close'), type('stop api')]);
  await stopped('api');
  await type('start api');
  await running('api');
});
