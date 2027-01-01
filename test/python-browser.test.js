// Pythonのコンテナを、実際のChromiumで試す。
// 選択画面は自動操作できないため、本物のハンドルを持つOPFSのフォルダーを選んだことにする。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
/** 何も持っていない、別の人のブラウザに切り替える。 */
async function switchToAnother() {
  await context.close();
  context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(20000);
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
  for (const deadline = Date.now() + 20000; Date.now() < deadline;) {
    actual = await get(path);
    if (actual === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(actual, expected);
}

const output = () => session().locator('.terminal-output > *').allTextContents();

const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url));
/** 配布元の代わり。実行環境は、開発用に入れた pyodide から返す。 @returns 呼ばれたURLの一覧 */
async function fakeDistribution() {
  const requests = [];
  const wheel = 'greeting-1.2.0-py3-none-any.whl';
  const sha256 = createHash('sha256').update(await fixture(wheel)).digest('hex');
  await context.route((url) => url.origin !== origin && url.protocol === 'https:', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.href);
    const file = url.pathname.split('/').at(-1);
    const reply = (body, type = 'application/octet-stream') => route.fulfill({
      status: 200, body, headers: { 'access-control-allow-origin': '*', 'content-type': type },
    });
    if (url.pathname.startsWith('/npm/pyodide@314.0.8/')) {
      const type = file.endsWith('.mjs') ? 'text/javascript' : file.endsWith('.wasm') ? 'application/wasm' : undefined;
      return reply(await readFile(new URL(`../node_modules/pyodide/${file}`, import.meta.url)), type);
    }
    if (file.endsWith('.whl')) return reply(await fixture(file));
    if (url.pathname === '/simple/greeting/') {
      return reply(JSON.stringify({
        meta: { 'api-version': '1.1' }, name: 'greeting', versions: ['1.2.0'],
        files: [{ filename: wheel, url: `https://files.pythonhosted.org/${wheel}`, hashes: { sha256 }, size: 800 }],
      }), 'application/vnd.pypi.simple.v1+json');
    }
    return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: 'not found' });
  });
  return requests;
}
const MAIN = `from greeting import hello
import urllib.request

def app(environ, start_response):
    path = environ["PATH_INFO"]
    if path == "/go":
        start_response("302 Found", [("Location", "/there")])
        return []
    if path == "/call":
        body = urllib.request.urlopen("http://api:3001/").read()
    else:
        open("/app/count.txt", "a").write("x")
        body = hello(path).encode()
    start_response("200 OK", [("Content-Type", "text/plain")])
    return [body]
`;

test('フォルダーのPythonを動かし、保存した内容を反映する', async () => {
  const requests = await fakeDistribution();
  await save({ 'main.py': MAIN, 'requirements.txt': 'greeting' });
  await type('run --name api api');
  await type('open');
  await printed('hello を起動しました（:8000');
  await printed('Python の実行環境を取得しています');
  await responds('/@hello/8000/a', 'hello /a');
  assert.equal(await get('/@hello/8000/go'), 'hello /there');
  assert.match(await get('/@hello/8000/call'), /"container":"api"/);
  await type('exec hello cat /app/count.txt');
  await printed('xx');
  await type('exec hello python -c "import greeting, os; print(greeting.hello(os.getcwd())); open(\'made.txt\', \'w\')"');
  await printed('hello /app');
  await type('diff hello');
  await printed('A /app/count.txt\nA /app/made.txt');

  const count = requests.length;
  await save({ 'main.py': MAIN.replace('hello(path)', 'hello("new")') });
  await responds('/@hello/8000/a', 'hello new');
  assert.equal(requests.length, count); // 保存のたびに取り直さない

  await type('exec hello pip uninstall greeting');
  await printed('取り除きました');
  await type('exec hello pip list');
  await printed('まだ何も入っていません');
  await type('exec hello python main.py');
  await printed('pip install greeting', 'error');
  await type('exec hello pip install nothing');
  await printed('見つからない', 'error');
  await type('exec api python -c 1');
  await printed('このコンテナには python がありません', 'error');
});

test('Dockerfileで作って渡すと、受け取った側はパッケージを取得せずに動く', async () => {
  await fakeDistribution();
  await save({
    Dockerfile: 'FROM python\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\nCOPY main.py .\nCMD ["python", "main.py"]',
    'main.py': MAIN, 'requirements.txt': 'greeting==1.2.0\n',
  });
  await type('build -t py');
  await printed('py を作りました');
  assert.match((await output()).join('\n'), /RUN pip install -r requirements\.txt\n入れました: greeting 1\.2\.0/);
  const { body } = await download('save py');

  await switchToAnother();
  const requests = await fakeDistribution();
  await type('pull python');
  await printed('実行環境を取得しました');
  await type('pull python');
  await printed('すでにあります');
  const count = requests.length;
  await choose(body);
  await type('load');
  await printed('py を読み込みました');
  await type('run --name p py');
  await responds('/@p/8000/z', 'hello /z');
  assert.equal(requests.length, count);
});
