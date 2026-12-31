import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { buildImage, saveImage } from '../src/core/image.js';
import { OverlayFS } from '../src/core/overlay-fs.js';
import { MemoryStore } from '../src/core/store-memory.js';
import { buildDockerfile, matchSources } from '../src/dockerfile/build.js';
import { parseDockerfile } from '../src/dockerfile/parse.js';

let store;
beforeEach(async () => {
  store = new MemoryStore();
  await buildImage(store, { ref: 'base', files: { '/etc/motd': 'hi' }, servers: {} });
});

const filesOf = (entries) => new Map(Object.entries(entries).map(([path, text]) => [path, new File([text], path)]));
/** 作って保存し、キャッシュが使われた行の番号と、できたイメージを返す。 */
async function build(files, { ref = 'x', ...options } = {}) {
  const steps = [];
  const { config, added } = await buildDockerfile({
    store, files: filesOf(files), findImage: (name) => store.getImage(name), onStep: (text) => steps.push(text), ...options,
  });
  for (const { layer, blobs } of added) await store.putLayer(layer, blobs);
  const image = await saveImage(store, ref, config);
  const fs = await OverlayFS.open({ store, containerId: `look-${ref}`, layerIds: image.layers });
  return { image, steps, fs, cached: steps.filter((step) => step.endsWith('CACHED')).map((step) => Number(/\d+/.exec(step)[0])) };
}

test('コメント、続きの行、大文字小文字を読む', () => {
  assert.deepEqual(parseDockerfile('# a\nfrom base\n\nRUN echo a \\\n  # 途中\n  && echo b\nCMD ["x.js"]').map((i) => [i.line, i.name, i.args]), [
    [2, 'FROM', 'base'], [4, 'RUN', 'echo a && echo b'], [7, 'CMD', '["x.js"]']]);
});

test('COPY の元を探す', () => {
  const files = filesOf({ 'package.json': '', 'package-lock.json': '', 'src/a.js': '', 'src/lib/b.js': '', 'srcx.js': '' });
  const match = (pattern) => matchSources(files, pattern).map(({ path, isDir }) => path + (isDir ? '/' : ''));
  assert.deepEqual(match('package*.json'), ['package-lock.json', 'package.json']);
  assert.deepEqual(match('./src'), ['src/']);
  assert.deepEqual(match('src/*'), ['src/a.js', 'src/lib/']);
  assert.deepEqual(match('.'), ['/']);
  for (const pattern of ['../x', 'none', '.env']) assert.throws(() => match(pattern));
});

test('1行ずつレイヤーを積み、設定を引き継ぐ', async () => {
  const { image, fs } = await build({
    Dockerfile: `FROM base AS main
WORKDIR /srv
ENV NAME=api DIR="a b"
WORKDIR $NAME
COPY src lib/
COPY one.txt two.txt ./
COPY one.txt renamed.txt
COPY one.txt lib
RUN echo "$DIR" > env.txt && rm two.txt && mkdir -p x/y
LABEL a=b
EXPOSE 80/tcp 81
CMD ["node", "lib/server.js"]`,
    'src/server.js': 'S', 'src/deep/x.js': 'X', 'one.txt': '1', 'two.txt': '2',
  });
  assert.deepEqual(await fs.listFiles('/srv/api'), ['deep/x.js', 'one.txt', 'server.js'].map((f) => `/srv/api/lib/${f}`)
    .concat(['env.txt', 'one.txt', 'renamed.txt'].map((f) => `/srv/api/${f}`)).sort());
  assert.equal(await fs.readFile('/srv/api/env.txt', 'utf-8'), 'a b\n');
  assert.deepEqual([image.env, image.workdir, image.servers],
    [{ NAME: 'api', DIR: 'a b' }, '/srv/api', { 80: '/srv/api/lib/server.js', 81: '/srv/api/lib/server.js' }]);
  assert.equal(image.layers.length, image.history.filter((h) => h.layer).length);
  assert.equal(image.history.find((h) => h.instruction.startsWith('COPY src')).size, 2);
  // 作ったイメージを、別の Dockerfile の土台にできる
  const child = await build({ Dockerfile: 'FROM x\nENV NAME=child\nRUN echo c > c.txt' }, { ref: 'child' });
  assert.equal(await child.fs.readFile('/srv/api/c.txt', 'utf-8'), 'c\n');
  assert.deepEqual([child.image.env.NAME, child.image.servers], ['child', image.servers]);
});

test('変わった行から後だけを作り直す', async () => {
  const files = { Dockerfile: 'FROM base\nCOPY a.txt /a\nRUN cat /a > /b\nCOPY . /all\nRUN echo x > /c', 'a.txt': '1', 'z.txt': '1' };
  const first = await build(files);
  assert.deepEqual(first.cached, []);
  const same = await build(files, { ref: 'y' });
  assert.deepEqual([same.cached, same.image.id], [[2, 3, 4, 5], first.image.id]);
  assert.deepEqual((await build({ ...files, 'z.txt': '2' })).cached, [2, 3]);
  assert.deepEqual((await build({ ...files, 'a.txt': '2' })).cached, []);
  assert.deepEqual((await build({ ...files, Dockerfile: files.Dockerfile.replace('echo x', 'echo y') }, { ref: 'z' })).cached, [2, 3, 4]);
  assert.deepEqual((await build(files, { noCache: true })).cached, []);
});

test('失敗したら、行を示して何も残さない', async () => {
  const before = await store.collectGarbage();
  for (const [text, pattern] of [
    ['', /FROM/], ['RUN ls', /FROM/], ['FROM', /FROM イメージ/], ['FROM base\nRUN echo a > /a\nRUN apt-get update', /3行目: RUN apt-get[^]*apt-get はありません/],
    ['FROM base\nFROM base', /マルチステージ/], ['FROM base\nADD a b', /COPY を使って/], ['FROM base\nHOGE', /HOGE/],
    ['FROM base\nCOPY none .', /none/], ['FROM base\nCOPY --from=x a b', /--from/], ['FROM base\nCOPY a', /COPY 元 先/],
    ['FROM base\nCMD npm start', /サーバーのファイル1つ/], ['FROM base\nCMD ["a.js]', /二重引用符/],
    ['FROM base\nCMD a.js', /イメージの中にありません: \/a\.js/], ['FROM base\nEXPOSE 99999', /ポート/], ['FROM base\nEXPOSE 80', /CMD/],
    ['FROM base\nRUN curl http://api/', /使えません/], ['FROM base\nRUN ls &&', /&&/],
  ]) {
    await assert.rejects(build({ Dockerfile: text }), (error) => error.code === 'EBUILD' && pattern.test(error.message), text);
  }
  assert.deepEqual([before, await store.collectGarbage(), (await store.listImages()).length], [[], [], 1]);
});
