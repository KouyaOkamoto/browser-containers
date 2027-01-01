import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { normalizeRef, parseEnv, parseMount, parseMounts } from '../src/core/container-options.js';
import { ContainerError } from '../src/core/errors.js';
import { buildImage } from '../src/core/image.js';
import { OverlayFS } from '../src/core/overlay-fs.js';
import { MemoryStore } from '../src/core/store-memory.js';
import { ContainerShell } from '../src/shell/container-shell.js';
import { HostShell } from '../src/shell/host-shell.js';
import { tokenize } from '../src/shell/parse.js';

let shell, inside, containers, requests, attached, edited, created;

// ファイルシステムは本物、コンテナの管理と通信は記録だけの代役を使う
beforeEach(async () => {
  const store = new MemoryStore();
  const { layers } = await buildImage(store, { ref: 'api', files: { '/etc/motd': 'hello\n' } });
  const open = (id) => OverlayFS.open({ store, containerId: id, layerIds: layers });
  containers = [{ id: 'abc123', name: 'api', image: 'api', servers: { 3000: '/x' }, env: { WHO: 'a b' }, running: true, fs: await open('a') }];
  requests = [];
  const byId = (id) => containers.find((c) => c.id === id);
  attached = [];
  const engine = {
    ps: async () => [...containers],
    images: async () => [{ ref: 'api', id: 'f'.repeat(64), layers }],
    create: async ({ name, image, env, volumes }) => {
      created = { name, env, volumes };
      const container = { id: `new${containers.length}`, name, image, servers: {}, running: false };
      containers.push(container);
      return container;
    },
    stop: async (id) => { byId(id).running = false; },
    rm: async (id) => {
      if (byId(id).running) throw new ContainerError('EBUSY', '実行中');
      containers = containers.filter((c) => c.id !== id);
    },
    commit: async () => ({ id: 'e'.repeat(64) }),
    fs: (id, method, ...args) => byId(id).fs[method](...args),
  };
  const fetch = async (url, { method, body, headers }) => {
    requests.push([url, method, body, headers['x-container-from']]);
    return new Response('body', { status: 201 });
  };
  edited = [];
  const openEditor = ({ name }, target) => edited.push([name, target]);
  shell = new HostShell({
    openEditor,
    engine,
    start: async (id) => { byId(id).running = true; },
    attach: ({ name }) => attached.push(name),
    openFolder: async (container) => `open:${container?.name}`,
    logs: (name) => (name === 'api' ? ':3000 hi' : undefined),
    fetch,
  });
  inside = new ContainerShell({ engine, container: containers[0], openEditor, fetch });
});

const ok = async (line, target = shell) => {
  const { ok: success, output } = await target.run(line);
  assert.ok(success, `${line} → ${output}`);
  return output;
};
const fails = async (line, pattern, target = shell) => {
  const { ok: success, output } = await target.run(line);
  assert.equal(success, false, `${line} は失敗するはず`);
  assert.match(output, pattern);
};

test('引用符と記号を区別して分ける', () => {
  assert.deepEqual(tokenize(`curl -d '{"a": 1}' x`), ['curl', '-d', '{"a": 1}', 'x']);
  assert.deepEqual(tokenize('sh -c "echo \\"a\\" > /b"'), ['sh', '-c', 'echo "a" > /b']);
  assert.deepEqual(tokenize('echo a>>b'), ['echo', 'a', { op: '>>' }, 'b']);
  assert.deepEqual(tokenize('a"b c"d ""'), ['ab cd', '']);
  assert.throws(() => tokenize('echo "a'), { code: 'ESYNTAX' });
});

test('run に環境変数とボリュームを渡す', async () => {
  await ok(`run --name x -e A=1 -e "B=x=y z" --env C= -v data:/data --volume=log:/log:ro api`);
  assert.deepEqual(created, { name: 'x', env: { A: '1', B: 'x=y z', C: '' }, volumes: ['data:/data', 'log:/log:ro'] });
  await fails('volume', /使い方/);
  await fails('run --mount a api', /-v/);
});

test('&& でつなぐと、失敗した所で止まる', async () => {
  assert.equal(await ok('echo a && echo b > /b && cat /b', inside), 'a\nb\n');
  await fails('cat /none && echo c > /c', /ENOENT/, inside);
  await fails('cat /c', /ENOENT/, inside);
  await fails('echo a &&', /&&/, inside);
});

test('イメージの名前を確かめる', () => {
  assert.equal(normalizeRef('a/b:latest'), 'a/b');
  assert.equal(normalizeRef('a:v1.2'), 'a:v1.2');
  for (const name of ['A', '', 'a b', 'a:', 'a:b:c']) assert.throws(() => normalizeRef(name), { code: 'EINVAL' });
});

test('環境変数とボリュームの書き方を確かめる', () => {
  assert.deepEqual(parseMounts(['b:/x/y/', 'a:/x:ro']), [
    { volume: 'a', path: '/x', readonly: true }, { volume: 'b', path: '/x/y', readonly: false }]);
  assert.throws(() => parseMount('./src:/app'), /open/);
  assert.throws(() => parseMount('C:\\work:/app'), { code: 'EINVAL' });
  for (const text of ['/data', 'a', 'a:data', 'a:/x:rx', 'a:/', 'a b:/x']) assert.throws(() => parseMount(text), { code: 'EINVAL' });
  assert.throws(() => parseMounts(['a:/x', 'b:/x/']), /同じ場所/);
  assert.deepEqual(parseEnv([['A', 1]]), { A: '1' });
  assert.throws(() => parseEnv([['A']]), /名前=値/);
  assert.throws(() => parseEnv([['1A', 'x']]), { code: 'EINVAL' });
});

test('コンテナの中では $NAME を置き換える', async () => {
  assert.equal(await ok('env', inside), 'WHO=a b\n');
  assert.equal(await ok(`echo $WHO "<\${WHO}>" '$WHO' \\$WHO "\\$WHO" [$NONE] $5`, inside), 'a b <a b> $WHO $WHO $WHO [] $5\n');
  assert.equal(await ok("exec api sh -c 'echo $WHO'"), 'a b\n');
  assert.equal(await ok('exec api env'), 'WHO=a b\n');
});

test('ps、run、stop、start、rm', async () => {
  assert.match(await ok('docker ps'), /abc123\s+api\s+Up\s+3000\s+api/);
  assert.match(await ok('run -d api'), /api-2/);
  await ok('run --name=x api');
  assert.deepEqual(containers.map((c) => c.name), ['api', 'api-2', 'x']);
  await ok('stop api abc');
  assert.doesNotMatch(await ok('ps'), /abc123/);
  assert.match(await ok('ps -a'), /abc123\s+api\s+Exited/);
  await ok('start api');
  await fails('rm api', /EBUSY/);
  await ok('rm -f api x');
  assert.deepEqual(containers.map((c) => c.name), ['api-2']);
  await fails('stop none', /コンテナがありません/);
  await fails('stop', /使い方/);
});

test('execでファイルを操作する', async () => {
  assert.equal(await ok('exec api ls'), 'etc');
  assert.equal(await ok('exec api cat etc/motd'), 'hello\n');
  await ok('exec api sh -c "echo a  b > /etc/motd"');
  await ok('exec api sh -c \'echo "c  d" >> /etc/motd\'');
  assert.equal(await ok('exec api cat /etc/motd'), 'a b\nc  d\n');
  await ok('exec api mkdir -p /x/y');
  await fails('exec api rm /x', /ENOTEMPTY/);
  await ok('exec api rm -rf /x /none');
  await fails('exec api ls /x', /ENOENT/);
  await fails('exec api vim', /vim はありません/);
});

test('curlのURLとオプションを変換する', async () => {
  assert.equal(await ok('curl http://api:3000/users?a=1'), 'body');
  assert.equal(await ok(`curl api -d '{"n":1}' -i`), 'HTTP 201\nbody');
  await ok('curl -X put /@api/3000/motd');
  assert.deepEqual(requests, [
    ['/@api/3000/users?a=1', 'GET', undefined, undefined],
    ['/@api/80/', 'POST', '{"n":1}', undefined],
    ['/@api/3000/motd', 'PUT', undefined, undefined],
  ]);
  await fails('curl http://localhost:3000/', /コンテナの名前/);
  await fails('curl https://example.com/', /形だけ/);
});

test('Dockerとの違いは、理由を添えて断る', async () => {
  await fails('exec api echo a > /etc/motd', /sh -c/);
  await fails('exec -it api vim', /sh だけ/);
  await fails('run -p 80:80 api', /要りません/);
  await fails('push nginx', /レジストリ/);
  await fails('ls /', /コンテナを押すと/);
  await fails('constructor', /コマンドがありません/);
  await fails('ps | grep api', /対応していません/);
});

test('コンテナの中では、現在のディレクトリを基準に操作する', async () => {
  const run = (line) => ok(line, inside);
  assert.equal(inside.prompt, 'api:/$');
  await run('mkdir -p /work/sub');
  await run('cd work');
  assert.equal(inside.prompt, 'api:/work$');
  await run('echo hi > a.txt');
  assert.equal(await run('cat ./a.txt ../etc/motd'), 'hi\nhello\n');
  assert.equal(await run('ls -l'), '-        3  a.txt\nd        0  sub');
  await run('cd ..');
  assert.equal(await run('pwd'), '/\n');
  await fails('cd /etc/motd', /ENOTDIR/, inside);
  await fails('cd /none', /ENOENT/, inside);
  await fails('echo a | cat', /記号/, inside);
  await fails('ps', /ブラウザ/, inside);
  assert.equal((await inside.run('exit')).exit, true);
});

test('コンテナの中のcurlは送信元を付け、localhostは自分を指す', async () => {
  await ok('curl http://localhost:3000/', inside);
  await ok('curl http://web:8080/', inside);
  assert.deepEqual(requests.map(([url, , , from]) => [url, from]), [['/@api/3000/', 'api'], ['/@web/8080/', 'api']]);
});

test('exec -it はターミナルを開く', async () => {
  await ok('exec -it api sh');
  assert.deepEqual(attached, ['api']);
});

test('restart、logs、open', async () => {
  await ok('run --name quiet api');
  await ok('restart api');
  assert.equal(containers[0].running, true);
  assert.equal(await ok('logs api'), ':3000 hi');
  assert.match(await ok('logs quiet'), /まだ/);
  assert.equal(await ok('open'), 'open:undefined');
  assert.equal(await ok('open api'), 'open:api');
});

test('edit で、開く場所とファイルを決める', async () => {
  await ok('edit api');
  await ok('edit api /etc');
  await ok('edit api etc/motd');
  await ok('edit', inside);
  assert.deepEqual(edited.map(([name, { folder, file }]) => [name, folder, file]), [
    ['api', '/', undefined], ['api', '/etc', undefined], ['api', '/', '/etc/motd'], ['api', '/', undefined]]);
  assert.equal((await shell.run('edit')).ok, false);
  assert.equal((await shell.run('edit api /none')).ok, false);
});
