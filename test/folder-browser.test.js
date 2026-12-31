// フォルダーの読み込みを、実際のChromiumで試す。
// 選択画面は自動操作できないため、本物のハンドルを持つOPFSのフォルダーを選んだことにする。
import assert from 'node:assert/strict';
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
      (await navigator.storage.getDirectory()).getDirectoryHandle('My App', { create: true }));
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
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('My App', { create: true });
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

const SERVER = (text) => `import { greet } from './lib/greet.js';
console.log('loaded', { a: 1 });
export default { fetch: () => new Response(greet('${text}')) };`;
const GREET = 'export const greet = (name) => `hello ${name}`;';

test('フォルダーのサーバーが動き、保存すると反映される', async () => {
  await save({
    'server.js': SERVER('one'), 'lib/greet.js': GREET, '.env': 'SECRET', 'node_modules/x/index.js': '', 'old.txt': 'x',
  });
  await type('open');
  await printed('my-app を起動しました（:3000、3ファイル）');
  await responds('/@my-app/3000/', 'hello one');
  await type('logs my-app');
  await printed(':3000 loaded {"a":1}');

  await save({ 'server.js': SERVER('two') });
  await printed('server.js の変更を反映しました');
  await responds('/@my-app/3000/', 'hello two');
  // import先だけを変えても反映される
  await save({ 'lib/greet.js': GREET.replace('hello', 'bye'), 'old.txt': null, 'new/deep/a.txt': 'A' });
  await responds('/@my-app/3000/', 'bye two');
  // 最後に保存したファイルまで反映されるのを待つ
  await printed('new/deep/a.txt');

  await page.getByRole('button', { name: 'my-app のターミナルを開く' }).click();
  await session().locator('.terminal-prompt').getByText('my-app:/app$').waitFor();
  await type('ls');
  await printed('server.js');
  assert.equal(await session().locator('.result').last().textContent(), 'lib\nnew\nserver.js');
  await type('cat new/deep/a.txt');
  await printed('A');
});

test('container.json の環境変数とボリュームが使え、作り直してもデータが残る', async () => {
  const app = {
    'container.json': '{ "servers": { "3000": "main.js" }, "env": { "GREETING": "hi" }, "volumes": ["notes:/data"] }',
    'main.js': `const top = process.env.GREETING;
export default { async fetch(request, { env, fs }) {
  await fs.appendFile('/data/log', 'x');
  return new Response([top, env.GREETING, await fs.readFile('/data/log', 'utf-8')].join(' '));
} };`,
  };
  await save(app);
  await type('open');
  await responds('/@my-app/3000/', 'hi hi x');
  await type('rm -f my-app');
  await page.locator('.flow-node').filter({ hasText: 'my-app' }).waitFor({ state: 'detached' });
  await save({ 'container.json': app['container.json'].replace('hi', 'bye') });
  await type('open');
  await printed('my-app を起動しました');
  await responds('/@my-app/3000/', 'bye bye xx');
});

test('壊れたコードのエラーが出て、直すと復帰する', async () => {
  await save({ 'server.js': 'export default {' });
  await type('open');
  await printed('my-app:3000', 'error');
  await save({ 'server.js': "import x from 'lodash'; export default { fetch() {} }" });
  await printed('lodash', 'error');
  await save({ 'server.js': 'export default { fetch: () => new Response("fixed") }' });
  await responds('/@my-app/3000/', 'fixed');
});

test('index.html だけのフォルダーは静的サイトになり、絶対パスも届く', async () => {
  await save({
    'index.html': '<!doctype html><link rel=stylesheet href="/css/a.css"><h1>top</h1><a href="/about/?q=1">about</a><script type=module src="/main.js"></script>',
    'css/a.css': 'h1 { background: url(/img/a.svg); color: rgb(1, 2, 3); }',
    'img/a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'main.js': 'document.title = (await (await fetch("/data.json")).json()).title;',
    'data.json': '{"title":"loaded"}',
    'about/index.html': '<h1>about page</h1>',
  });
  await type('open');
  await printed(':8080');
  const site = await context.newPage();
  const bad = [];
  site.on('response', (response) => { if (response.status() >= 400 && !response.url().endsWith('favicon.ico')) bad.push(response.url()); });
  const image = site.waitForResponse((response) => response.url().endsWith('/img/a.svg'));
  await site.goto(`${origin}/@my-app/8080/`);
  await site.waitForFunction(() => document.title === 'loaded');
  assert.equal(await site.locator('h1').evaluate((e) => getComputedStyle(e).color), 'rgb(1, 2, 3)');
  assert.equal((await image).status(), 200);
  await site.getByRole('link').click();
  await site.getByText('about page').waitFor();
  assert.equal(site.url(), `${origin}/@my-app/8080/about/?q=1`);
  assert.deepEqual(bad, []);
});

test('開き直しても監視が続き、止まっている間の変更も反映される', async () => {
  await save({ 'server.js': SERVER('one'), 'lib/greet.js': GREET });
  await type('open');
  await responds('/@my-app/3000/', 'hello one');
  await type('stop my-app');
  await page.locator('.flow-node.stopped').waitFor();
  await save({ 'server.js': SERVER('while stopped') });
  await type('start my-app');
  await responds('/@my-app/3000/', 'hello while stopped');
  await open();
  await save({ 'server.js': SERVER('after reload') });
  await responds('/@my-app/3000/', 'hello after reload');
  // 同じフォルダーをもう一度開いても、コンテナは増えない
  await type('open');
  await printed('監視しています');
  assert.equal(await page.locator('.flow-node').filter({ hasText: 'my-app' }).count(), 1);
  // 消した後なら、作り直せる
  await type('rm -f my-app');
  await page.locator('.flow-node').filter({ hasText: 'my-app' }).waitFor({ state: 'detached' });
  await type('open');
  await printed('my-app を起動しました');
});

test('許可が切れていたら知らせ、openで再開できる', async () => {
  await save({ 'server.js': SERVER('one'), 'lib/greet.js': GREET });
  await type('open');
  await responds('/@my-app/3000/', 'hello one');
  await page.addInitScript(() => { FileSystemHandle.prototype.queryPermission = async () => 'prompt'; });
  await open();
  await printed('open my-app で再開できます');
  assert.equal(await get('/@my-app/3000/'), 'hello one');
  await save({ 'server.js': SERVER('two') });
  await type('open my-app');
  await responds('/@my-app/3000/', 'hello two');
  await type('open web');
  await printed('フォルダーから作ったコンテナではありません', 'error');
});

test('動かせないフォルダーは、理由を伝えて何も作らない', async () => {
  await save({ 'README.md': '' });
  await type('open');
  await printed('動かすものが見つかりません', 'error');
  assert.equal(await page.locator('.flow-node').count(), 4);
});

// 実際のjsDelivrの代わりに、同じ形の応答を返す
async function fakeCdn() {
  const requests = [];
  const responses = {
    'greet@latest/package.json': '{"version":"1.0.0"}',
    'greet@^1/package.json': '{"version":"1.0.0"}',
    'greet@^1.0.0/package.json': '{"version":"1.0.0"}',
    'greet@1.0.0/+esm': 'import{mark}from"/npm/mark@2.0.0/+esm";export default(n)=>"hi "+n+mark',
    'greet@1.0.0/loud/+esm': 'export const loud=(s)=>s.toUpperCase()',
    'mark@2.0.0/+esm': 'export const mark="!"',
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
const PACKAGE_SERVER = `import greet from 'greet';
import { loud } from 'greet/loud';
export default { fetch: () => new Response(loud(greet('a'))) };`;

test('package.json のパッケージが入り、開き直しても通信せずに動く', async () => {
  const requests = await fakeCdn();
  await save({ 'server.js': PACKAGE_SERVER, 'package.json': '{"dependencies":{"greet":"^1"}}' });
  await type('open');
  await printed('パッケージを入れました（greet@1.0.0）');
  await responds('/@my-app/3000/', 'HI A!');
  const count = requests.length;
  await open();
  await responds('/@my-app/3000/', 'HI A!');
  assert.equal(requests.length, count);
});

test('足りないパッケージを知らせ、コンテナの中の npm install で直せる', async () => {
  await fakeCdn();
  await save({ 'server.js': PACKAGE_SERVER });
  await type('open');
  await printed('npm install greet', 'error');
  await page.getByRole('button', { name: 'my-app のターミナルを開く' }).click();
  await type('npm install greet');
  await printed('入れました: greet@1.0.0');
  await responds('/@my-app/3000/', 'HI A!');
  await type('cat package.json');
  await printed('"greet": "^1.0.0"');
  await type('npm ls');
  await printed('greet@1.0.0');
  await type('npm i nothing-here');
  await printed('見つかりません', 'error');
  await type('npm uninstall greet');
  await printed('取り除きました');
  await type('npm ls');
  await printed('まだ何も');
});

test('静的サイトの画面でも、パッケージを名前で import できる', async () => {
  await fakeCdn();
  await save({
    'index.html': '<!doctype html><html><head><title>x</title></head><body><script type="module">import g from "greet"; import "./b.js"; document.title = g("inline");</script></body></html>',
    'b.js': 'import { loud } from "greet/loud"; document.documentElement.dataset.b = loud("b");',
    'package.json': '{"dependencies":{"greet":"^1"}}',
  });
  await type('open');
  await printed('を起動しました');
  const site = await context.newPage();
  await site.goto(`${origin}/@my-app/8080/`);
  await site.waitForFunction(() => document.title === 'hi inline!');
  assert.equal(await site.evaluate(() => document.documentElement.dataset.b + document.compatMode), 'BCSS1Compat');
});

test('TypeScriptのサーバーが動き、誤りの場所を知らせ、直すと復帰する', async () => {
  const server = "import { greet } from './greet';\nconst name: string = 'ts';\nexport default { fetch: () => new Response(greet({ name })) };";
  const greet = (word) => `export interface Who { name: string }\nexport const greet = (who: Who): string => '${word} ' + who.name;`;
  await save({ 'server.ts': server, 'greet.ts': greet('hello') });
  await type('open');
  await responds('/@my-app/3000/', 'hello ts');
  await save({ 'greet.ts': 'export const greet = (who: ) => 1;' });
  await printed('/app/greet.ts:1:', 'error');
  await save({ 'greet.ts': greet('bye') });
  await responds('/@my-app/3000/', 'bye ts');
});

test('静的サイトでTSXが動き、CSSと画像も import できる', async () => {
  await context.route('https://cdn.jsdelivr.net/npm/**', (route) => {
    const path = decodeURIComponent(route.request().url().split('/npm/')[1]);
    const body = path.endsWith('package.json') ? '{"version":"19.0.0"}'
      : path.includes('jsx-runtime') ? 'export const jsx=(t,p)=>Object.assign(document.createElement(t),p);export const jsxs=jsx;'
        : 'export default {}';
    route.fulfill({ headers: { 'access-control-allow-origin': '*' }, contentType: 'text/javascript', body });
  });
  await save({
    'index.html': '<!doctype html><title>x</title><body><script type="module" src="/src/main.tsx"></script></body>',
    'src/main.tsx': 'import { App } from "./App";\nimport "./style.css";\ndocument.body.append(App({ text: "hi" }));',
    'src/App.tsx': 'import logo from "./logo.svg";\nexport const App = ({ text }: { text: string }) => <img alt={text} src={logo} />;',
    'src/style.css': 'img { width: 77px }',
    'public/data.txt': 'from public',
    'src/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
    'package.json': '{"dependencies":{"react":"^19"}}',
  });
  await type('open');
  await printed('を起動しました');
  const site = await context.newPage();
  await site.goto(`${origin}/@my-app/8080/`);
  await site.locator('img[alt=hi]').waitFor();
  await site.locator('img').evaluate((img) => img.decode());
  assert.equal(await site.locator('img').evaluate((img) => getComputedStyle(img).width), '77px');
  assert.equal(await get('/@my-app/8080/data.txt'), 'from public');
  assert.equal(await get('/@my-app/8080/none.txt'), 'Not Found\n');
  await save({ 'src/App.tsx': 'export const App = <;' });
  await printed('src/App.tsx:1:', 'error');
});

test('保存すると開いている画面が再読み込みされ、失敗したら前の画面を残す', async () => {
  const server = (text) => `export default { fetch: () => new Response('<!doctype html><title>${text}</title><p style="height:3000px">', { headers: { 'content-type': 'text/html' } }) };`;
  await save({ 'server.js': server('one') });
  await type('open');
  await responds('/@my-app/3000/', '<!doctype html><title>one</title><p style="height:3000px">'); // fetchの結果は変えない
  const site = await context.newPage();
  const other = await context.newPage();
  await other.goto(`${origin}/@web/8080/`);
  await other.evaluate(() => { window.kept = true; });
  await site.goto(`${origin}/@my-app/3000/#here`);
  assert.equal(await site.evaluate(() => document.compatMode + document.scripts.length), 'CSS1Compat0');
  await site.evaluate(() => scrollTo(0, 500));

  await save({ 'server.js': server('two') });
  await site.waitForFunction(() => document.title === 'two' && scrollY === 500);
  assert.equal(await other.evaluate(() => window.kept), true);

  await site.evaluate(() => { window.kept = true; });
  await save({ 'server.js': 'export default {' });
  await printed('my-app:3000 Unexpected', 'error');
  assert.equal(await site.evaluate(() => window.kept && document.title), 'two');

  // 失敗している間に開いた画面も、直すと復帰する
  await site.reload();
  await site.getByText('動いていません').waitFor();
  await save({ 'server.js': server('three') });
  await site.waitForFunction(() => document.title === 'three');
});

test('管理側のページを開き直しても、アプリの画面は再読み込みしない', async () => {
  await save({ 'index.html': '<!doctype html><title>app</title>' });
  await type('open');
  await printed('を起動しました');
  const site = await context.newPage();
  await site.goto(`${origin}/@my-app/8080/`);
  await site.evaluate(() => { window.kept = true; });
  await open();
  await responds('/@my-app/8080/', '<!doctype html><title>app</title>');
  assert.equal(await site.evaluate(() => window.kept), true);
  // 続けて保存しても、最後の内容になる
  for (const title of ['a', 'b', 'c']) await save({ 'index.html': `<!doctype html><title>${title}</title>` });
  await site.waitForFunction(() => document.title === 'c');
});

test('FileSystemObserver がなくても、定期的に調べて反映する', async () => {
  await page.addInitScript(() => { delete window.FileSystemObserver; });
  await open();
  await save({ 'server.js': SERVER('one'), 'lib/greet.js': GREET });
  await type('open');
  await responds('/@my-app/3000/', 'hello one');
  await save({ 'server.js': SERVER('two') });
  await responds('/@my-app/3000/', 'hello two');
});
