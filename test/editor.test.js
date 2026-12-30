// エディター（VS Code）を実際のChromiumで動かす。手元のファイルを変える操作を重点的に確かめる。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { startServer } from '../dev-server.js';
import { searchLines, searchPattern } from '../src/editor/files.js';

const { chromium } = createRequire(import.meta.url)('playwright');

let server, browser, context, page, origin, external;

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
  context.setDefaultTimeout(15_000);
  external = [];
  context.on('request', (request) => {
    const { protocol, hostname } = new URL(request.url());
    if (protocol.startsWith('http') && hostname !== 'localhost') external.push(request.url());
  });
  await context.addInitScript(() => {
    window.showDirectoryPicker = async () => (
      (await navigator.storage.getDirectory()).getDirectoryHandle('My App', { create: true }));
  });
  page = await context.newPage();
  await page.goto(origin);
  await page.locator('html[data-ready=true]').waitFor();
});
afterEach(() => context.close());

/** 手元のファイルを書く。 */
const save = (files) => page.evaluate(async (entries) => {
  const root = await showDirectoryPicker();
  for (const [path, text] of Object.entries(entries)) {
    const parts = path.split('/');
    const name = parts.pop();
    let directory = root;
    for (const part of parts) directory = await directory.getDirectoryHandle(part, { create: true });
    const writable = await (await directory.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  }
}, files);
/** 手元のすべてのファイルを { パス: 中身 } で返す。 */
const local = () => page.evaluate(async () => {
  const files = {};
  const walk = async (directory, prefix) => {
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'directory') await walk(handle, `${prefix}${name}/`);
      else files[prefix + name] = await (await handle.getFile()).text();
    }
  };
  await walk(await showDirectoryPicker(), '');
  return files;
});
const command = async (line) => {
  const input = page.locator('.terminal-session:not([hidden]) input');
  await input.fill(line);
  await input.press('Enter');
};
const printed = (text) => page.locator('.terminal-output > *').filter({ hasText: text }).last().waitFor();
const get = (path) => page.evaluate(async (url) => (await fetch(url)).text(), path);
async function until(read, expected) {
  let actual;
  for (const deadline = Date.now() + 8000; Date.now() < deadline;) {
    actual = await read();
    if (typeof expected === 'function' ? expected(actual) : actual === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`時間切れ: ${JSON.stringify(actual)}`);
}

async function edit(line) {
  const opened = context.waitForEvent('page');
  await command(line);
  const editor = await opened;
  await editor.locator('.monaco-workbench .explorer-viewlet .monaco-list-row').first().waitFor();
  return editor;
}
const opened = (editor, text) => editor.locator('.editor-instance .view-lines').filter({ hasText: text }).waitFor();
async function replaceAll(editor, text) {
  await editor.locator('.editor-instance .view-lines').click();
  await editor.keyboard.press('Control+a');
  await editor.keyboard.insertText(text);
}
const dialog = (editor) => editor.locator('dialog.confirm');
const answer = async (editor, name, { remember = false } = {}) => {
  await dialog(editor).waitFor();
  if (remember) await dialog(editor).getByRole('checkbox').check();
  await dialog(editor).getByRole('button', { name }).click();
};
const row = (editor, name) => editor.locator('.explorer-viewlet .monaco-list-row').filter({ hasText: name });
/** ページの中から、エディターが使うのと同じ操作を直接呼ぶ。確認には「はい」と答える。 */
const operate = (name, calls) => page.evaluate(async ([container, list]) => {
  const { IdbStore } = await import('/src/core/store-idb.js');
  const { Engine } = await import('/src/engine.js');
  const { LinkStore } = await import('/src/folder/link-store.js');
  const { ContainerFiles } = await import('/src/editor/files.js');
  const engine = new Engine(await IdbStore.open());
  const asked = [];
  const files = new ContainerFiles({
    engine,
    container: (await engine.ps()).find((c) => c.name === container),
    links: await LinkStore.open(),
    confirm: async (folder, items) => { asked.push(...items); return { accepted: true, remember: false }; },
  });
  const errors = [];
  for (const [method, path, ...args] of list) {
    const values = method === 'writeFile' ? [new TextEncoder().encode(args[0])] : args;
    await files[method](path, ...values).catch((error) => errors.push(error.code));
  }
  return { asked, errors };
}, [name, calls]);

const SERVER = (text) => `export default { fetch: () => new Response('${text}') };\n`;

test('検索は、記号をそのまま扱い、単語や大文字の指定に従う', () => {
  const find = (options, text = 'a.b axb\nFoo foo food') => (
    searchLines(text, searchPattern(options), 100).flatMap(({ line, matches }) => matches.map(([start]) => `${line}:${start}`)));
  assert.deepEqual(find({ pattern: 'a.b' }), ['0:0']);
  assert.deepEqual(find({ pattern: 'a.b', isRegExp: true }), ['0:0', '0:4']);
  assert.deepEqual(find({ pattern: 'foo' }), ['1:0', '1:4', '1:8']);
  assert.deepEqual(find({ pattern: 'foo', isCaseSensitive: true, isWordMatch: true }), ['1:4']);
  assert.equal(searchLines('aaaa', searchPattern({ pattern: 'a' }), 3)[0].matches.length, 3);
  assert.deepEqual(find({ pattern: 'x*', isRegExp: true }, 'ab'), []);
});

test('付属のコンテナは、確認なしで保存でき、サーバーに反映される', async () => {
  const editor = await edit('edit api app/users.js');
  await opened(editor, 'export default');
  assert.equal(await editor.title().then((title) => title.includes('api')), true);
  assert.equal(await editor.evaluate(() => crossOriginIsolated), true);
  await replaceAll(editor, SERVER('from editor'));
  await editor.keyboard.press('Control+s');
  await until(() => get('/@api/3000/'), 'from editor');
  assert.equal(await dialog(editor).count(), 0);
  assert.deepEqual(external, []);

  // ターミナルでの変更が、開いているエディターに出る
  await command('exec api sh -c "echo changed > /app/users.js"');
  await opened(editor, 'changed');
});

test('手元のフォルダーは、確認してから変わる。チェックすると次から聞かない', async () => {
  await save({ 'server.js': SERVER('one'), 'other.js': 'export const a = 1;\n' });
  await command('open');
  await printed('を起動しました');
  let editor = await edit('edit my-app server.js');
  await opened(editor, 'one');

  await replaceAll(editor, SERVER('two'));
  await editor.keyboard.press('Control+s');
  await dialog(editor).getByText('更新: server.js').waitFor();
  await answer(editor, 'いいえ');
  await editor.waitForTimeout(600);
  assert.equal(await editor.locator('.notification-toast').count(), 0);
  assert.equal((await local())['server.js'], SERVER('one'));
  assert.equal(await get('/@my-app/3000/'), 'one');
  await opened(editor, 'two'); // 編集中の内容は残る

  await editor.keyboard.press('Control+s');
  await answer(editor, 'はい');
  await until(() => get('/@my-app/3000/'), 'two');
  assert.equal((await local())['server.js'], SERVER('two'));

  // チェックしなければ、また聞く。Escは「いいえ」と同じ
  await replaceAll(editor, SERVER('three'));
  await editor.keyboard.press('Control+s');
  await dialog(editor).waitFor();
  await editor.keyboard.press('Escape');
  await dialog(editor).waitFor({ state: 'detached' });
  assert.equal((await local())['server.js'], SERVER('two'));
  await editor.keyboard.press('Control+s');
  await answer(editor, 'はい', { remember: true });
  await until(() => get('/@my-app/3000/'), 'three');

  // 開き直しても、もう聞かない
  await editor.close();
  editor = await edit('edit my-app server.js');
  await opened(editor, 'three');
  await replaceAll(editor, SERVER('four'));
  await editor.keyboard.press('Control+s');
  await until(() => get('/@my-app/3000/'), 'four');
  assert.equal((await local())['server.js'], SERVER('four'));
  assert.equal(await dialog(editor).count(), 0);
});

test('前回のタブが復元されるときも、同じファイルを開ける', async () => {
  let editor = await edit('edit api app/users.js');
  await opened(editor, 'export default');
  // VS Codeは、開いているタブを約5秒ごとに記録する
  await editor.waitForTimeout(6500);
  await editor.close();
  const reopened = context.waitForEvent('page');
  await command('edit api app/users.js');
  editor = await reopened;
  await opened(editor, 'export default');
  await row(editor, 'app').first().waitFor();
});

test('ファイルをまたいだ補完と、検索が使える', async () => {
  await save({
    'server.ts': "import { greet } from './greet';\nexport default { fetch: () => new Response(greet({ who: 'a' })) };\n",
    'greet.ts': 'export const greet = (o: { who: string; volume?: number }) => o.who;\n',
  });
  await command('open');
  await printed('を起動しました');
  const editor = await edit('edit my-app');
  await editor.keyboard.press('Control+p');
  await editor.keyboard.type('server.ts');
  await editor.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'server.ts' }).first().click();
  await opened(editor, 'greet');
  await editor.locator('.editor-instance .view-lines').click();
  await editor.keyboard.press('Control+End');
  await editor.keyboard.type('greet({ ');
  await until(async () => {
    // 型の読み込みが終わる前の候補が残るので、毎回閉じてから調べ直す
    await editor.keyboard.press('Escape');
    await editor.keyboard.press('Control+Space');
    await editor.waitForTimeout(500);
    return editor.locator('.suggest-widget .monaco-list-row').allInnerTexts();
  }, (rows) => rows.some((text) => text.includes('volume')));
  await editor.keyboard.press('Escape');
  await editor.keyboard.press('Control+Shift+f');
  await editor.keyboard.type('volume');
  await editor.locator('.search-view .monaco-list-row').filter({ hasText: 'greet.ts' }).waitFor();
  assert.deepEqual(external, []);
});

test('npmパッケージの型を補完に使い、コンテナには入れない', async () => {
  const module = 'export const greet = (o) => o.who;';
  const responses = {
    'greet@^1/package.json': '{"name":"greet","version":"1.0.0","types":"./index.d.ts"}',
    'greet@1.0.0/package.json': '{"name":"greet","version":"1.0.0","types":"./index.d.ts"}',
    'greet@1.0.0/+esm': module,
    'greet@1.0.0/index.d.ts': "export * from './greet.js';",
    'greet@1.0.0/greet.d.ts': 'export declare const greet: (o: { who: string; volume?: number }) => string;',
    'greet@^2/package.json': '{"name":"greet","version":"2.0.0","types":"./index.d.ts"}',
    'greet@2.0.0/package.json': '{"name":"greet","version":"2.0.0","types":"./index.d.ts"}',
    'greet@2.0.0/+esm': module,
    'greet@2.0.0/index.d.ts': "export * from './greet.js';",
    'greet@2.0.0/greet.d.ts': 'export declare const greet: (o: { who: string; pitch?: number }) => string;',
  };
  await context.route('https://cdn.jsdelivr.net/npm/**', (route) => {
    const path = decodeURIComponent(route.request().url().split('/npm/')[1]);
    route.fulfill({
      status: path in responses ? 200 : 404,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'text/javascript' },
      body: responses[path] ?? 'not found',
    });
  });
  await save({
    'package.json': '{ "dependencies": { "greet": "^1" } }',
    'server.ts': "import { greet } from 'greet';\nexport default { fetch: () => new Response(greet({ who: 'a' })) };\n",
  });
  await command('open');
  await printed('を起動しました');
  const editor = await edit('edit my-app server.ts');
  await opened(editor, 'greet');
  await editor.locator('.editor-instance .view-lines').click();
  await editor.keyboard.press('Control+End');
  await editor.keyboard.type('greet({ ');
  const suggests = (name) => until(async () => {
    await editor.keyboard.press('Escape');
    await editor.keyboard.press('Control+Space');
    await editor.waitForTimeout(500);
    return editor.locator('.suggest-widget .monaco-list-row').allInnerTexts();
  }, (rows) => rows.some((text) => text.includes(name)));
  await suggests('volume');

  // コンテナに入っているのは、実行用のファイルだけ
  const inside = await page.evaluate(async () => {
    const { Engine } = await import('/src/engine.js');
    const { IdbStore } = await import('/src/core/store-idb.js');
    const engine = new Engine(await IdbStore.open());
    const { id } = (await engine.ps()).find(({ name }) => name === 'my-app');
    return engine.fs(id, 'readdir', '/app/node_modules');
  });
  assert.deepEqual(inside.filter((name) => !name.startsWith('.')), ['greet@1.0.0']);

  // エディターを開いたままバージョンを変えても、新しい型に変わる
  await save({ 'package.json': '{ "dependencies": { "greet": "^2" } }' });
  await suggests('pitch');
  assert.deepEqual(external.filter((url) => !url.startsWith('https://cdn.jsdelivr.net/npm/')), []);
});

test('作成、移動、削除が手元に反映され、取り込んでいないファイルは残る', async () => {
  await save({ 'server.js': SERVER('one'), 'src/a.js': 'a', 'src/sub/b.js': 'b', 'src/.env': 'SECRET', 'lib/c.js': 'c' });
  await command('open');
  await printed('を起動しました');
  const editor = await edit('edit my-app');
  assert.deepEqual(await operate('my-app', [
    ['writeFile', '/app/new/deep.js', 'new'],
    ['rename', '/app/lib', '/app/moved'],
    ['rename', '/app/server.js', '/app/SERVER.js'],
    ['rename', '/app/SERVER.js', '/app/server.js'],
    ['delete', '/app/src'],
  ]), {
    asked: ['作成: new/deep.js', '移動: lib/c.js → moved/c.js', '移動: server.js → SERVER.js', '移動: SERVER.js → server.js',
      '削除: src/a.js', '削除: src/sub/b.js'],
    errors: [],
  });
  assert.deepEqual(await local(), { 'server.js': SERVER('one'), 'new/deep.js': 'new', 'moved/c.js': 'c', 'src/.env': 'SECRET' });
  await until(() => get('/@my-app/3000/'), 'one');
  // エディターの一覧にも出る
  await row(editor, 'moved').waitFor();
  await row(editor, 'src').waitFor({ state: 'detached' });
});

test('手元と食い違うときや、取り込んでいないファイルには書き込まない', async () => {
  await save({ 'server.js': SERVER('one'), 'a.js': 'a', '.env': 'SECRET' });
  await command('open');
  await printed('を起動しました');
  await page.evaluate(async () => { // 監視が追いつく前の状態を作る
    const { LinkStore } = await import('/src/folder/link-store.js');
    const store = await LinkStore.open();
    const [{ id, stamps }] = await store.list();
    await store.update(id, { stamps: { ...stamps, 'server.js': 'old' } });
  });
  const { asked, errors } = await operate('my-app', [
    ['writeFile', '/app/server.js', 'overwritten'],
    ['writeFile', '/app/.env', 'from editor'],
    ['rename', '/app/a.js', '/app/.a.js'],
    ['rename', '/app/a.js', '/app/server.js'],
    ['writeFile', '/tmp.txt', 'outside'],
  ]);
  assert.deepEqual(asked, ['更新: server.js']);
  assert.deepEqual(errors, ['ECONFLICT', 'EINVAL', 'EEXIST']);
  assert.deepEqual(await local(), { 'server.js': SERVER('one'), 'a.js': 'a', '.env': 'SECRET' });
});

test('停止中や、ないコンテナは理由を伝える', async () => {
  await command('stop api');
  await printed('api');
  await command('edit api');
  await printed('実行中ではありません');
  await page.goto(`${origin}/edit.html?container=none`);
  await page.getByText('コンテナがありません').waitFor();
});
