import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { beforeEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { packImages, storeImages, unpackImages } from '../src/archive/image-archive.js';
import { readTar, writeTar } from '../src/archive/tar.js';
import { buildImage, commitContainer, saveImage } from '../src/core/image.js';
import { OverlayFS } from '../src/core/overlay-fs.js';
import { MemoryStore } from '../src/core/store-memory.js';

const text = (bytes) => new TextDecoder().decode(bytes);
const bytes = (string) => new TextEncoder().encode(string);
const LONG = `/app/${'長い名前'.repeat(20)}/${'x'.repeat(120)}.js`;

let store;
/** 付属の base と、削除や置き換えを含む mine を作る。 */
async function prepare() {
  const created = new MemoryStore();
  await buildImage(created, { ref: 'base', files: { '/etc/motd': 'hi', '/old/a': '1', '/old/b': '2' }, servers: { 3000: '/s.js' }, builtin: true });
  const { layers, servers } = await created.getImage('base');
  await created.addContainer({ id: 'c', name: 'c', image: 'base', layers, servers, env: { MSG: 'a=b "c"\n日本' }, workdir: '/app' });
  const fs = await OverlayFS.open({ store: created, containerId: 'c', layerIds: layers });
  await fs.rm('/etc/motd');
  await fs.rm('/old', { recursive: true });
  await fs.mkdir('/old');
  await fs.writeFile('/old/c', new Uint8Array([0, 255, 10]));
  await fs.mkdir(LONG.slice(0, LONG.lastIndexOf('/')), { recursive: true });
  await fs.writeFile(LONG, 'long');
  await fs.writeFile('/app/empty', '');
  await commitContainer(created, await created.getContainer('c'), 'mine:v1');
  return created;
}
beforeEach(async () => { store = await prepare(); });

const pack = async (...refs) => packImages(store, await Promise.all(refs.map((ref) => store.getImage(ref))));

test('tarは、本物のtarコマンドと互いに読める', () => {
  const entries = [{ name: 'd', mtime: 1e12 }, { name: 'd/a', body: bytes('A') }, { name: LONG.slice(1), body: bytes('x'.repeat(513)) }];
  const tar = writeTar(entries);
  const run = (args, input) => execFileSync('tar', args, { input, env: { ...process.env, LC_ALL: 'C.UTF-8' } });
  assert.deepEqual(run(['-tf', '-', '--quoting-style=literal'], tar).toString().trim().split('\n'), ['d/', 'd/a', LONG.slice(1)]);
  assert.equal(run(['-xOf', '-', LONG.slice(1)], tar).length, 513);
  for (const format of ['gnu', 'pax', 'ustar']) {
    const made = readTar(run(['-cf', '-', `--format=${format}`, '-C', new URL('..', import.meta.url).pathname, 'examples/memo']));
    const found = made.find(({ name }) => name === 'examples/memo/compose.yaml');
    assert.match(text(found.body), /services:/);
    assert.equal(made[0].type, 'dir');
  }
});

test('別の場所で読み込むと、同じイメージになる', async () => {
  const mine = await store.getImage('mine:v1');
  for (const file of [await pack('mine:v1'), gzipSync(await pack('mine:v1'))]) {
    const other = new MemoryStore();
    const images = await unpackImages(new Uint8Array(file));
    assert.deepEqual(await storeImages(other, images), [{ ref: 'mine:v1', layers: 2, added: 2, status: 'new' }]);
    const loaded = await other.getImage('mine:v1');
    assert.deepEqual([loaded.id, loaded.layers, loaded.env, loaded.workdir, loaded.servers],
      [mine.id, mine.layers, mine.env, mine.workdir, mine.servers]);
    assert.deepEqual(loaded.history, mine.history);
    const fs = await OverlayFS.open({ store: other, containerId: 'x', layerIds: loaded.layers });
    assert.deepEqual(await fs.listFiles('/'), [LONG, '/app/empty', '/old/c'].sort());
    assert.deepEqual(await fs.readFile('/old/c'), new Uint8Array([0, 255, 10]));
    assert.equal(await fs.readFile(LONG, 'utf-8'), 'long');
    assert.deepEqual((await storeImages(other, images))[0].status, 'same');
  }
});

test('複数のイメージは、共通のレイヤーを1度だけ入れる', async () => {
  const tar = await pack('base', 'mine:v1');
  assert.equal(readTar(tar).filter(({ name }) => name.endsWith('layer.tar')).length, 2);
  const other = new MemoryStore();
  assert.deepEqual((await storeImages(other, await unpackImages(tar))).map(({ ref, added }) => [ref, added]), [['base', 1], ['mine:v1', 1]]);
  assert.equal((await other.getImage('base')).builtin, undefined);
});

test('名前が重なったら置き換え、付属のイメージなら何も変えない', async () => {
  const layers = (await store.getImage('base')).layers;
  await saveImage(store, 'mine:v1', { layers, servers: {} });
  const other = await prepare();
  assert.equal((await storeImages(other, await unpackImages(await pack('mine:v1'))))[0].status, 'replaced');
  assert.deepEqual((await other.getImage('mine:v1')).servers, {});

  const third = await prepare();
  await buildImage(third, { ref: 'base', files: { '/other': 'x' }, builtin: true });
  const before = await third.listImages();
  const images = await unpackImages(await pack('mine:v1', 'base'));
  await assert.rejects(storeImages(third, images), /付属のイメージと同じ名前/);
  assert.deepEqual(await third.listImages(), before);
});

test('build のキャッシュの鍵は渡さない', async () => {
  const { layers, servers } = await store.getImage('base');
  await saveImage(store, 'k', { layers, servers, history: [{ instruction: 'RUN x', layer: layers[0], size: 1, key: 'secret' }] });
  assert.equal((await unpackImages(await pack('k')))[0].history[0].key, undefined);
});

test('壊れたファイルや、別の種類のファイルを断る', async () => {
  const good = await pack('mine:v1');
  const change = (edit) => {
    const entries = readTar(good).map(({ name, body }) => ({ name, body: body.slice() }));
    return writeTar(edit(entries) ?? entries);
  };
  const configOf = (entries) => entries.find(({ name }) => /^\w+\.json$/.test(name) && name !== 'manifest.json');
  const editConfig = (from, to) => change((entries) => {
    const config = configOf(entries);
    assert.ok(text(config.body).includes(from), from);
    config.body = bytes(text(config.body).replace(from, to));
  });
  const flipped = change((entries) => { const { body } = entries.find(({ name }) => name.endsWith('layer.tar')); body[body.indexOf(0x68, 512)] = 0x69; });
  for (const [file, pattern] of [
    [new Uint8Array(), /save で作った/], [bytes('PNG'.repeat(400)), /save で作った/], [good.slice(0, good.length / 2 | 0), /途中で切れて/],
    [gzipSync(good).subarray(0, 300), /圧縮/], [writeTar([{ name: 'a', body: bytes('a') }]), /manifest\.json がありません/],
    [change((entries) => entries.filter((entry) => entry !== configOf(entries))), /がありません/],
    [flipped, /作ったときと違います|壊れています/], [editConfig('browser-containers.servers', 'x'), /本物のDocker/],
    [editConfig('/s.js\\"', 's.js\\"'), /設定を読めません/], [editConfig('"MSG=', '"M-G='), /設定を読めません/],
  ]) await assert.rejects(unpackImages(new Uint8Array(file)), (error) => error.code === 'EARCHIVE' && pattern.test(error.message), String(pattern));
});
