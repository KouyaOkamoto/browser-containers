// NodeではMemoryStore、ブラウザではIdbStoreに対して、同じケースを実行する。
import { OverlayFS, normalizePath } from '../src/core/overlay-fs.js';
import { buildImage, commitContainer } from '../src/core/image.js';

function equal(actual, expected) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`期待: ${e}\n実際: ${a}`);
}
async function fails(promise, code) {
  const error = await promise.then(() => null, (e) => e);
  if (error?.code !== code) throw new Error(`${code} になるはずが: ${error}`);
}

const FILES = { '/etc/motd': 'hello', '/lib/a.js': 'A', '/lib/sub/b.js': 'B' };

async function setup(store, containerId = 'c1', events = []) {
  const image = await buildImage(store, { ref: 'base', files: FILES });
  const open = (id = containerId, layerIds = image.layers) => OverlayFS.open({
    store, containerId: id, layerIds, emit: (type, detail) => events.push([type, detail.path]),
  });
  return { image, open, fs: await open() };
}

export const cases = {
  'パスを正規化する': async () => {
    equal(normalizePath('/a/./b//../c/'), '/a/c');
    equal(normalizePath('/../..'), '/');
  },
  '下層を読める': async (store) => {
    const { fs } = await setup(store);
    equal(await fs.readFile('/etc/motd', 'utf-8'), 'hello');
    equal(await fs.readdir('/'), ['etc', 'lib']);
    equal(await fs.readdir('/lib'), ['a.js', 'sub']);
    equal((await fs.stat('/etc/motd')).size, 5);
    equal(await fs.listFiles('/lib'), ['/lib/a.js', '/lib/sub/b.js']);
    await fails(fs.readFile('/none'), 'ENOENT');
    await fails(fs.readFile('/lib'), 'EISDIR');
    await fails(fs.readdir('/etc/motd'), 'ENOTDIR');
  },
  '書き込みと削除は他のコンテナに見えない': async (store) => {
    const { fs, open } = await setup(store);
    const other = await open('c2');
    await fs.writeFile('/etc/motd', 'changed');
    await fs.rm('/lib/a.js');
    equal(await fs.readFile('/etc/motd', 'utf-8'), 'changed');
    equal(await fs.exists('/lib/a.js'), false);
    equal(await other.readFile('/etc/motd', 'utf-8'), 'hello');
    equal(await other.readFile('/lib/a.js', 'utf-8'), 'A');
  },
  '開き直しても変更が残る': async (store) => {
    const { fs, open } = await setup(store);
    await fs.mkdir('/data');
    await fs.writeFile('/data/x', 'X');
    await fs.rm('/lib', { recursive: true });
    const again = await open();
    equal(await again.readFile('/data/x', 'utf-8'), 'X');
    equal(await again.readdir('/'), ['data', 'etc']);
  },
  '追記は下層の内容をコピーしてから行う（copy-up）': async (store) => {
    const events = [];
    const { fs } = await setup(store, 'c1', events);
    await fs.appendFile('/etc/motd', '!');
    await fs.appendFile('/etc/motd', '!');
    equal(await fs.readFile('/etc/motd', 'utf-8'), 'hello!!');
    equal(events, [['fs.copy-up', '/etc/motd'], ['fs.write', '/etc/motd'], ['fs.write', '/etc/motd']]);
  },
  '下層を消したときだけwhiteoutを置く': async (store) => {
    const { fs } = await setup(store);
    await fs.writeFile('/tmp', '');
    await fs.rm('/tmp');
    equal(await store.listUpper('c1'), []);
    await fs.writeFile('/etc/motd', 'x');
    await fs.rm('/etc/motd');
    equal((await store.listUpper('c1')).map((e) => [e.path, e.type]), [['/etc/motd', 'whiteout']]);
    await fails(fs.rm('/etc/motd'), 'ENOENT');
  },
  '消して作り直したディレクトリに、下層の中身は戻らない': async (store) => {
    const { fs, open } = await setup(store);
    await fs.rm('/lib', { recursive: true });
    await fs.mkdir('/lib/sub', { recursive: true });
    equal(await fs.readdir('/lib'), ['sub']);
    equal(await fs.readdir('/lib/sub'), []);
    equal(await (await open()).readdir('/lib/sub'), []);
    await fs.rm('/lib', { recursive: true });
    equal(await fs.exists('/lib'), false);
  },
  'ディレクトリをファイルに置き換えられる': async (store) => {
    const { fs } = await setup(store);
    await fs.rm('/lib', { recursive: true });
    await fs.writeFile('/lib', 'file');
    equal(await fs.exists('/lib/a.js'), false);
    await fails(fs.writeFile('/lib/a.js', ''), 'ENOTDIR');
  },
  '不正な操作はエラーになる': async (store) => {
    const { fs } = await setup(store);
    await fails(fs.writeFile('/no/such', ''), 'ENOENT');
    await fails(fs.writeFile('/lib', ''), 'EISDIR');
    await fails(fs.mkdir('/lib'), 'EEXIST');
    await fails(fs.mkdir('/x/y'), 'ENOENT');
    await fails(fs.rm('/lib'), 'ENOTEMPTY');
    await fails(fs.rm('/', { recursive: true }), 'EPERM');
    await fails(fs.readFile('relative'), 'EINVAL');
  },
  '並行した追記が失われない': async (store) => {
    const { fs } = await setup(store);
    await Promise.all(Array.from({ length: 20 }, () => fs.appendFile('/log', 'x')));
    equal((await fs.stat('/log')).size, 20);
  },
  '同じ内容のイメージは同じレイヤーになる': async (store) => {
    const { image } = await setup(store);
    equal((await buildImage(store, { ref: 'copy', files: FILES })).layers, image.layers);
  },
  'commitは追加、変更、削除を引き継ぐ': async (store) => {
    const { fs, image, open } = await setup(store);
    await fs.writeFile('/etc/motd', 'v2');
    await fs.rm('/lib', { recursive: true });
    await fs.mkdir('/lib');
    await fs.writeFile('/lib/new.js', 'N');
    const container = { id: 'c1', layers: image.layers, servers: { 80: '/lib/new.js' } };
    const committed = await commitContainer(store, container, 'v2');
    equal(committed.layers.slice(0, -1), image.layers);
    equal(committed.servers, { 80: '/lib/new.js' });
    const child = await open('c2', committed.layers);
    equal(await child.readFile('/etc/motd', 'utf-8'), 'v2');
    equal(await child.readdir('/lib'), ['new.js']);
    equal(await store.listUpper('c2'), []);
  },
  'コンテナ名は重複できず、削除すると書き込み層も消える': async (store) => {
    const { fs } = await setup(store);
    await store.addContainer({ id: 'c1', name: 'api' });
    await fails(store.addContainer({ id: 'c9', name: 'api' }), 'EEXIST');
    await fs.writeFile('/x', 'x');
    await store.updateUpper('c10', [{ path: '/keep', entry: { path: '/keep', type: 'dir' } }]);
    await store.deleteContainer('c1');
    equal(await store.listUpper('c1'), []);
    equal((await store.getUpperBody('c1', '/x')) === undefined, true);
    equal((await store.listUpper('c10')).length, 1);
    equal((await store.findContainer('api')) === undefined, true);
  },
};
