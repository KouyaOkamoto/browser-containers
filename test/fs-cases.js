// NodeではMemoryStore、ブラウザではIdbStoreに対して、同じケースを実行する。
import { OverlayFS, normalizePath } from '../src/core/overlay-fs.js';
import { buildImage, commitContainer } from '../src/core/image.js';
import { parseMounts } from '../src/core/container-options.js';
import { MountedFS, volumeId } from '../src/core/mounted-fs.js';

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

/** Web Locksの代役。同じ名前の仕事を1つずつ順に行う。 */
function serialLock() {
  const tails = new Map();
  return (name, mode, task) => {
    const result = (tails.get(name) ?? Promise.resolve()).then(task);
    tails.set(name, result.catch(() => {}));
    return result;
  };
}
async function mounted(store, id, volumes, { lock = serialLock(), events = [] } = {}) {
  const { layers } = await buildImage(store, { ref: 'base', files: FILES });
  return MountedFS.open({
    store, containerId: id, layerIds: layers, mounts: parseMounts(volumes), lock, emit: (type, { path }) => events.push([type, path]),
  });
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
    const container = { id: 'c1', image: 'base', layers: image.layers, servers: { 80: '/lib/new.js' } };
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
  'ボリュームは複数のコンテナで共有され、書き込み層には入らない': async (store) => {
    const lock = serialLock();
    const events = [];
    const a = await mounted(store, 'c1', ['users:/data'], { lock, events });
    const b = await mounted(store, 'c2', ['users:/var/shared'], { lock });
    await a.mkdir('/data/sub');
    await a.writeFile('/data/sub/x', 'X');
    equal(events.slice(-2), [['fs.mkdir', '/data/sub'], ['fs.write', '/data/sub/x']]);
    equal(await b.readFile('/var/shared/sub/x', 'utf-8'), 'X');
    equal(await a.readdir('/'), ['data', 'etc', 'lib']);
    equal(await a.listFiles('/'), ['/data/sub/x', '/etc/motd', '/lib/a.js', '/lib/sub/b.js']);
    equal(await a.listFiles('/data/sub'), ['/data/sub/x']);
    equal((await store.listUpper('c1')).map((e) => e.path), ['/data']);
    // 2つのコンテナから同時に追記しても失われない
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a.appendFile('/data/log', 'x') : b.appendFile('/var/shared/log', 'x'))));
    equal((await a.stat('/data/log')).size, 20);
  },
  'ボリュームのエラーは、コンテナから見たパスで伝える': async (store) => {
    const fs = await mounted(store, 'c1', ['v:/data/deep', 'fixed:/ro:ro']);
    const error = await fs.readFile('/data/deep/none').catch((e) => e);
    equal(error.message, 'ENOENT: 見つかりません: /data/deep/none');
    await fails(fs.writeFile('/ro/x', ''), 'EROFS');
    await fails(fs.rm('/ro/x'), 'EROFS');
    equal(await fs.readdir('/ro'), []);
    await fails(fs.rm('/data/deep', { recursive: true }), 'EBUSY');
    await fails(fs.rm('/data', { recursive: true }), 'EBUSY');
    await fails(fs.rm('/', { recursive: true }), 'EPERM');
    await fails(fs.listFiles('/etc/motd'), 'ENOTDIR');
    await fs.mkdir('/data/deep', { recursive: true });
    await fails(fs.mkdir('/data/deep'), 'EEXIST');
    await fails(mounted(store, 'c3', ['v:/etc/motd']), 'EEXIST');
  },
  '空のボリュームには、もとの中身を写す': async (store) => {
    const first = await mounted(store, 'c1', ['v:/lib']);
    equal(await first.listFiles('/lib'), ['/lib/a.js', '/lib/sub/b.js']);
    await first.writeFile('/lib/a.js', 'changed');
    const second = await mounted(store, 'c2', ['v:/lib']);
    equal(await second.readFile('/lib/a.js', 'utf-8'), 'changed');
    equal(await (await mounted(store, 'c3', [])).readFile('/lib/a.js', 'utf-8'), 'A');
    // ボリュームの中に別のボリュームを置くと、内側が優先される
    const nested = await mounted(store, 'c4', ['inner:/lib/sub', 'v:/lib']);
    await nested.writeFile('/lib/sub/b.js', 'inner');
    equal(await second.readFile('/lib/sub/b.js', 'utf-8'), 'B');
    equal((await nested.inspect()).filter((e) => e.path === '/lib/sub/b.js').map((e) => e.volume), ['inner']);
  },
  'ボリュームは、使うコンテナがある間は消せず、コンテナを消しても残る': async (store) => {
    const mounts = parseMounts(['v:/data']);
    await store.addContainer({ id: 'c1', name: 'a', mounts, created: 1 });
    await store.addVolume({ name: 'v', created: 2 });
    equal(await store.listVolumes(), [{ name: 'v', created: 1 }]);
    await (await mounted(store, 'c1', ['v:/data'])).writeFile('/data/x', 'X');
    equal(await store.deleteVolume('v', volumeId('v')), ['a']);
    await store.deleteContainer('c1');
    equal((await store.listUpper(volumeId('v'))).map((e) => e.path), ['/x']);
    equal(await store.deleteVolume('v', volumeId('v')), []);
    equal([await store.listVolumes(), await store.listUpper(volumeId('v'))], [[], []]);
  },
  '使われなくなったレイヤーと本体だけを消す': async (store) => {
    const { image } = await setup(store);
    const other = await buildImage(store, { ref: 'other', from: 'base', files: { '/x': 'only-other', '/y': 'hello' } });
    await store.addContainer({ id: 'c5', name: 'user', layers: other.layers });
    await store.deleteImage('other');
    equal(await store.collectGarbage(), []);
    await store.deleteContainer('c5');
    const layer = await store.getLayer(other.layers.at(-1));
    const hashOf = (path) => layer.entries.find((e) => e.path === path).hash;
    equal(await store.collectGarbage(), [layer.id]);
    equal((await store.getBlob(hashOf('/x'))) === undefined, true);
    equal(new TextDecoder().decode(await store.getBlob(hashOf('/y'))), 'hello'); // base も使っている
    equal((await store.getLayer(image.layers[0])).id, image.layers[0]);
  },
};
