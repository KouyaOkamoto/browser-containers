// 設計メモの合格条件を、実際のChromiumで複数のタブを開いて確かめる。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { startServer } from '../dev-server.js';

const { chromium } = createRequire(import.meta.url)('playwright');

let server, browser, context, manager, origin;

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
  context = await browser.newContext(); // 保存領域もService Workerも毎回まっさら
  context.setDefaultTimeout(8000);
  manager = await context.newPage();
  await manager.goto(`${origin}/manager.html`);
  await manager.locator('html[data-ready=true]').waitFor();
});
afterEach(() => context.close());

const rowOf = (name) => manager.locator(`[data-container="${name}"]`);
const isRunning = (page) => page.locator('#state[data-state=running]').waitFor();
const hasStatus = (name, text) => rowOf(name).getByText(text, { exact: true }).waitFor();

async function openedBy(action) {
  const [page] = await Promise.all([context.waitForEvent('page'), action()]);
  return page;
}
async function run(name, image = name) {
  const page = await openedBy(async () => {
    await manager.locator('#run select').selectOption(image);
    await manager.locator('#run input').fill(name);
    await manager.locator('#run button').click();
  });
  await isRunning(page);
  return page;
}
async function startAgain(name) {
  await hasStatus(name, '停止');
  const page = await openedBy(() => rowOf(name).getByText('start').click());
  await isRunning(page);
  return page;
}
const request = (page, url, init) => page.evaluate(async ([u, i]) => {
  const response = await fetch(u, i);
  return {
    status: response.status, error: response.headers.get('x-container-error'), text: await response.text(),
  };
}, [url, init]);
const addUser = (page, name) => request(page, '/@api/3000/users', {
  method: 'POST', body: JSON.stringify({ name }),
});

test('IndexedDBでも、ファイルシステムの全ケースが通る', async () => {
  const results = await manager.evaluate(async () => {
    const { cases } = await import('/test/fs-cases.js');
    const { IdbStore } = await import('/src/core/store-idb.js');
    const failed = [];
    for (const [name, runCase] of Object.entries(cases)) {
      const store = await IdbStore.open(`test:${name}`);
      await runCase(store).catch((e) => failed.push(`${name}: ${e.message}`));
      store.close();
    }
    return { failed, count: Object.keys(cases).length };
  });
  assert.deepEqual(results.failed, []);
  assert.ok(results.count > 0);
});

test('合格条件1・2: 別々のタブで起動し、webからapiを名前で呼べる', async () => {
  const api = await run('api');
  const web = await run('web');
  assert.notEqual(api, web);
  assert.equal((await addUser(web, 'Alice')).status, 201);
  const reply = await request(web, '/@api/3000/users?x=1');
  assert.deepEqual([reply.status, JSON.parse(reply.text)], [200, [{ id: 1, name: 'Alice' }]]);
  // webコンテナのサーバー（Worker）からも呼べる
  assert.deepEqual(JSON.parse((await request(manager, '/@web/8080/user-count')).text), { count: 1 });
  // webが配信する画面を開いて使える
  const site = await context.newPage();
  await site.goto(`${origin}/@web/8080/`);
  await site.getByRole('listitem').getByText('Alice').waitFor();
  await site.getByPlaceholder('名前').fill('Bob');
  await site.getByRole('button', { name: '追加' }).click();
  await site.getByRole('listitem').getByText('Bob').waitFor();
});

test('合格条件3: 1つのコンテナで、2つのサーバーが別々のWorkerで動く', async () => {
  const api = await run('api');
  const [users, status] = await Promise.all([
    request(manager, '/@api/3000/users'), request(manager, '/@api/3001/'),
  ]);
  assert.equal(users.text, '[]');
  assert.equal(JSON.parse(status.text).port, 3001);
  assert.equal(api.workers().length, 2);
  // 片方を止めても、もう片方は動く
  await api.locator('#servers tr').filter({ hasText: '3000' }).getByText('kill').click();
  assert.equal((await request(manager, '/@api/3000/users')).error, 'connection-refused');
  assert.equal((await request(manager, '/@api/3001/')).status, 200);
  await api.locator('#servers tr').filter({ hasText: '3000' }).getByText('再起動').click();
  await api.locator('#servers tr').filter({ hasText: '3000' }).getByText('listening').waitFor();
  assert.equal((await request(manager, '/@api/3000/users')).status, 200);
});

test('合格条件4: ベースレイヤーを共有し、書き込みと削除は互いに見えない', async () => {
  await run('api');
  await run('web');
  const containers = await manager.evaluate(async () => {
    const { IdbStore } = await import('/src/core/store-idb.js');
    return (await IdbStore.open()).listContainers();
  });
  assert.equal(containers[0].layers[0], containers[1].layers[0]);
  assert.notEqual(containers[0].layers[1], containers[1].layers[1]);

  const original = (await request(manager, '/@web/8080/motd')).text;
  await request(manager, '/@api/3000/motd', { method: 'PUT', body: 'apiだけの変更' });
  assert.equal((await request(manager, '/@api/3000/motd')).text, 'apiだけの変更');
  assert.equal((await request(manager, '/@web/8080/motd')).text, original);
  await request(manager, '/@web/8080/motd', { method: 'DELETE' });
  assert.equal((await request(manager, '/@web/8080/motd')).status, 404);
  assert.equal((await request(manager, '/@api/3000/motd')).text, 'apiだけの変更');
});

test('合格条件5・6: タブを閉じると停止が検知され、開き直すとデータが戻る', async () => {
  const api = await run('api');
  await addUser(manager, 'Alice');
  await hasStatus('api', '実行中');
  await api.close();
  await hasStatus('api', '停止');
  const stopped = await request(manager, '/@api/3000/users');
  assert.deepEqual([stopped.status, stopped.error], [502, 'not-running']);
  await startAgain('api');
  assert.equal(JSON.parse((await request(manager, '/@api/3000/users')).text)[0].name, 'Alice');
});

test('合格条件5: タブがクラッシュしても停止が検知され、データが戻る', async () => {
  const api = await run('api');
  await addUser(manager, 'Alice');
  await hasStatus('api', '実行中');
  const cdp = await context.newCDPSession(api);
  cdp.send('Page.crash').catch(() => {});
  await hasStatus('api', '停止');
  await startAgain('api');
  assert.equal(JSON.parse((await request(manager, '/@api/3000/users')).text)[0].name, 'Alice');
});

test('合格条件7: 同じコンテナを2つのタブで開くと、後のタブは起動しない', async () => {
  const api = await run('api');
  const second = await context.newPage();
  await second.goto(api.url());
  await second.getByText('別のタブで実行中です').waitFor();
  assert.equal(second.workers().length, 0);
  assert.equal((await request(manager, '/@api/3000/users')).status, 200);
  // 先のタブを閉じれば、後のタブで引き継げる
  await api.close();
  await second.locator('#start').click();
  await isRunning(second);
  assert.equal((await request(manager, '/@api/3000/users')).status, 200);
});

test('stop、commit、rmができる', async () => {
  const api = await run('api');
  await addUser(manager, 'Alice');
  await hasStatus('api', '実行中');
  manager.once('dialog', (dialog) => dialog.accept('api-v2'));
  await rowOf('api').getByText('commit').click();
  await manager.locator('#run option', { hasText: 'api-v2' }).waitFor({ state: 'attached' });
  await Promise.all([api.waitForEvent('close'), rowOf('api').getByText('stop').click()]);
  await hasStatus('api', '停止');
  await rowOf('api').getByText('rm').click();
  await rowOf('api').waitFor({ state: 'detached' });
  assert.equal((await request(manager, '/@api/3000/users')).error, 'name-not-found');
  // commitしたイメージはデータを引き継ぎ、同じ名前で作り直せる
  await run('api', 'api-v2');
  assert.equal(JSON.parse((await request(manager, '/@api/3000/users')).text)[0].name, 'Alice');
  // 名前の重複は断る
  await manager.locator('#run button').click();
  await manager.getByText('同じ名前のコンテナがあります').waitFor();
});

test('Service Workerが止まっても、次の通信で復帰する', async () => {
  await run('api');
  const cdp = await context.newCDPSession(manager);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  assert.equal((await request(manager, '/@api/3000/users')).status, 200);
});

test('強制再読み込みしたコンテナも通信できる', async () => {
  const api = await run('api');
  const cdp = await context.newCDPSession(api);
  await Promise.all([
    api.waitForEvent('domcontentloaded'), cdp.send('Page.reload', { ignoreCache: true }),
  ]);
  await isRunning(api);
  assert.equal((await request(api, '/@api/3000/users')).status, 200);
});

test('暴走したサーバーは504になり、killで止められる', async () => {
  await manager.evaluate(async () => {
    const { IdbStore } = await import('/src/core/store-idb.js');
    const { Engine } = await import('/src/engine.js');
    await new Engine(await IdbStore.open()).build({
      ref: 'broken',
      files: {
        '/loop.js': 'export default { fetch() { while (true); } }',
        '/throw.js': 'export default { fetch() { throw new Error("x"); } }',
        '/syntax.js': 'export default {',
      },
      servers: { 1: '/loop.js', 2: '/throw.js', 3: '/syntax.js' },
    });
  });
  await manager.locator('#run option', { hasText: 'broken' }).waitFor({ state: 'attached' });
  const page = await run('broken');
  assert.equal((await request(manager, '/@broken/2/')).status, 500);
  assert.equal((await request(manager, '/@broken/3/')).error, 'connection-refused');
  assert.equal((await request(manager, '/@broken/4/')).error, 'connection-refused');
  const hanging = await request(manager, '/@broken/1/');
  assert.deepEqual([hanging.status, hanging.error], [504, 'timeout']);
  const pending = request(manager, '/@broken/1/');
  await page.locator('#servers tr').first().getByText('kill').click();
  assert.equal((await pending).status, 502);
});
