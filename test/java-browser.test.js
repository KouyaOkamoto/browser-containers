// Javaのコンテナを、実際のChromiumで試す。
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


/**
 * CheerpJの代わり。ライセンスの都合で同梱できないので、bridge/Launcher.java と同じ順番で natives を呼ぶだけのもの。
 * Main.java の中身は、port: 番号、text: 応答 の形で書く。本物で動くことは手動で確かめる。
 */
function fakeCheerpJ() {
  let natives;
  const native = (name, ...args) => natives[`Java_bridge_Native_${name}`](undefined, ...args);
  const bytes = (text) => new Int8Array(new TextEncoder().encode(text));
  const text = (array) => new TextDecoder().decode(new Uint8Array(array));
  const files = new Map();
  const copy = async (entries) => {
    for (const entry of entries) {
      if (entry[0] === 'f') files.set(entry.slice(1), text(await native('read', entry.slice(1))));
      else if (entry[0] === '-') files.delete(entry.slice(1));
    }
  };
  self.cheerpjInit = async (options) => { natives = options.natives; };
  self.cheerpOSAddStringFile = () => {};
  const serve = async (source) => {
    const port = Number(/port: (\d+)/.exec(source)[1]);
    await native('listening', port);
    native('done', 1);
    for (;;) {
      const request = await native('next', port);
      if (request === null) return;
      await copy(await native('changes'));
      const [id, method, path] = request.split('\n');
      const body = text(await native('body', Number(id)));
      let reply = `${/text: (.*)/.exec(source)[1]} ${method} ${path} ${body} ${files.get('note.txt')}`;
      if (path === '/write') {
        await native('mkdir', 'out');
        await native('write', 'out/a.txt', bytes('A'));
        await native('remove', 'gone.txt');
      } else if (path === '/call') {
        const called = await native('fetch', 'http://api:3001/', 'GET', '', bytes(''));
        reply = `${await native('fetchedStatus', called)} ${text(await native('fetchedBody', called))}`;
      }
      await native('reply', Number(id), path === '/go' ? 302 : 200, path === '/go' ? 'Location: /there\n' : 'X-A: 1\n', bytes(reply));
    }
  };
  self.cheerpjRunMain = async (name, jar, mode) => {
    if (mode === 'save') {
      await native('write', 'saved.txt', bytes('S'));
      return 0;
    }
    await copy(await native('tree'));
    for (;;) {
      const [kind, file, ...args] = await native('command');
      await copy(await native('changes'));
      const source = files.get(file) ?? '';
      if (kind !== 'serve') {
        await native('print', `${kind} ${file} ${args} ${await native('environment')}`, 0);
        return source.includes('exit') ? 3 : 0;
      }
      if (source.includes('error')) {
        await native('print', `/files/${file}:1: エラー`, 1);
        await native('print', '\n', 1);
        native('done', 0);
      } else serve(source);
    }
  };
}
const serveCheerpJ = () => context.route('https://cjrtnc.leaningtech.com/5.1/loader.js', (route) => route.fulfill({
  contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: `(${fakeCheerpJ})()`,
}));

test('フォルダーのJavaを動かし、JVMを起動したまま保存した内容を反映する', async () => {
  await serveCheerpJ();
  await save({ 'Main.java': 'port: 8080 text: one', 'note.txt': 'N', 'gone.txt': '' });
  await type('run --name api api');
  await type('open');
  await printed('Built with CheerpJ');
  await responds('/@hello/8080/a?b=1', 'one GET /a?b=1  N');
  assert.equal(await get('/@hello/8080/go'), 'one GET /there  N');
  assert.match(await get('/@hello/8080/call'), /^200 .*"container":"api"/);
  await get('/@hello/8080/write');
  await type('diff hello');
  await printed('D /app/gone.txt\nA /app/out\nA /app/out/a.txt');

  await save({ 'Main.java': 'error' });
  await printed('/app/Main.java:1: エラー', 'error');
  assert.match(await get('/@hello/8080/a'), /failed/);
  await save({ 'Main.java': 'port: 8080 text: two', 'note.txt': 'M' });
  await responds('/@hello/8080/a', 'two GET /a  M');
  await save({ 'Main.java': 'port: 9999 text: two' });
  await printed('9999 番で待ち受けていますが、コンテナの設定は 8080 番です', 'error');
  assert.equal(page.workers().filter((worker) => worker.url().includes('/java/server-worker.js')).length, 1);
});

test('Dockerfileと、java、javac コマンド', async () => {
  await serveCheerpJ();
  await save({
    Dockerfile: 'FROM java\nWORKDIR /app\nCOPY . .\nENV NAME=x\nRUN javac *.java\nCMD ["java", "Main"]',
    'Main.java': 'port: 8080 text: one', 'B.java': '',
  });
  await type('build -t j');
  await printed('CMD のファイルがイメージの中にありません: /app/Main.class', 'error'); // 代役の javac は .class を作らない
  assert.match((await output()).join('\n'), /javac B\.java Main\.java NAME,x/);

  await type('run --name j java');
  await type('exec j java -version');
  await printed('java 21（Built with CheerpJ 5.1）');
  await type('exec j java Main a b');
  await printed('run Main a,b');
  await type('exec j cat saved.txt');
  await printed('S');
  await type('exec j java -jar x.jar');
  await printed('-jar には対応していません', 'error');
  await type('exec j java /app/Main.java');
  await printed('/ から始めずに', 'error');
  await type('pull java');
  await printed('Java 21 の実行環境を取得しました');
});

test('CheerpJを読み込めないときは、理由を知らせる', async () => {
  await context.route('https://cjrtnc.leaningtech.com/**', (route) => route.abort());
  await save({ 'Main.java': 'port: 8080 text: one' });
  await type('open');
  await printed('cjrtnc.leaningtech.com への接続が要ります', 'error');
});
