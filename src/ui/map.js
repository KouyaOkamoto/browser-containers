import { Compose, isComposeProject } from '../compose/compose.js';
import { onEvent } from '../core/events.js';
import { Builds } from '../dockerfile/builds.js';
import { Folders, pickFolder } from '../folder/folders.js';
import { ContainerHost } from '../runtime/container-host.js';
import { appUrl } from '../runtime/service-worker-client.js';
import { ContainerShell } from '../shell/container-shell.js';
import { HostShell } from '../shell/host-shell.js';
import { bootstrap } from './bootstrap.js';
import { $, coalesce } from './dom.js';
import { exitWatcher } from './exit-watcher.js';
import { downloadFile, pickFile } from './files.js';
import { FlowDiagram } from './flow-diagram.js';
import { Terminal } from './terminal.js';

// 初めて開いたときに用意するコンテナ。付属の web は、api という名前のコンテナを呼ぶ
const FIRST = ['web', 'api'];
// この画面で動かしていたコンテナのID。タブを閉じても残し、次に開いたときに動かし直す
const RESUME_KEY = 'bc:resume';
const BROWSER = 'browser'; // コンテナの外を操作するタブ

let engine;
let host;
let folders;
let containers = [];
const terminal = new Terminal($('#terminal'));
const map = new FlowDiagram($('#map'), (name) => {
  if (name === BROWSER) openBrowser();
  else attach(containers.find((c) => c.name === name));
});

const notify = (message, { error = false } = {}) => terminal.print(BROWSER, error ? 'error' : 'result', message);
const notifyError = (message) => notify(message, { error: true });

// サーバーの記録: Map(コンテナ名 → 行の配列)。このページを開いている間だけ持つ
const logs = new Map();
const LOG_LIMIT = 500;

function record({ type, container, port, message }) {
  const text = message ?? { 'server.listening': '起動しました', 'server.killed': '停止しました' }[type];
  if (!text) return;
  const lines = logs.get(container) ?? [];
  lines.push(`:${port} ${text}`);
  logs.set(container, lines.slice(-LOG_LIMIT));
  // 起動の失敗などは、logs を打たなくても気付けるようにする
  if (type === 'server.error') notifyError(`${container}${port ? `:${port}` : ''} ${text}`);
}

function openEditor({ id }, { folder, file }) {
  const url = new URL(appUrl('edit.html'), location.href);
  url.search = new URLSearchParams({ container: id, folder, ...(file && { file }) });
  // noopener で別プロセスにして、エディターの重さをこの画面に影響させない
  window.open(url, '_blank', 'noopener');
}

/** コンテナの中に入ったタブを開く。 */
function attach(container) {
  terminal.open(container.id, {
    label: container.name,
    createShell: () => new ContainerShell({ engine, container, openEditor }),
  });
  syncTabs();
}

const syncTabs = () => terminal.sync(new Map(containers.map((c) => [c.id, c.running])));

const readResume = () => JSON.parse(localStorage.getItem(RESUME_KEY)) ?? [];
const writeResume = (ids) => localStorage.setItem(RESUME_KEY, JSON.stringify(ids));

async function start(id) {
  await host.start(id, {
    // タブを閉じたときには呼ばれない。明示的に止めたものだけが一覧から外れる
    onStop() { writeResume(readResume().filter((other) => other !== id)); },
  });
  writeResume([...new Set([...readResume(), id])]);
}

/** 初回は web と api を用意し、2回目からは前回動いていたものを再開する。 */
async function resume() {
  const existing = await engine.ps();
  let ids = readResume().filter((id) => existing.some((c) => c.id === id));
  if (localStorage.getItem(RESUME_KEY) === null) {
    ids = [];
    for (const name of FIRST) {
      const found = existing.find((c) => c.name === name);
      ids.push((found ?? await engine.create({ name, image: name })).id);
    }
  }
  writeResume(ids);
  for (const id of ids) {
    await start(id).catch((error) => {
      // 別のタブで動いているなら、そのまま地図に出す
      if (error.code !== 'ERUNNING') notifyError(error.message);
    });
  }
}

const watch = exitWatcher(() => refresh());

const refresh = coalesce(async () => {
  containers = await engine.ps();
  containers.filter((c) => c.running).forEach(watch);
  map.setContainers(containers.map(({ name, servers, running, compose }) => ({
    name,
    project: compose?.project,
    running,
    ports: Object.keys(servers).map((port) => ({ port, href: appUrl(`@${name}/${port}/`) })),
  })));
  syncTabs();
  await folders?.update(containers);
});

let shell;
function openBrowser() {
  terminal.open(BROWSER, {
    label: 'ブラウザ',
    closable: false,
    createShell: () => ({
      prompt: '$',
      // 準備が終わる前に打たれたコマンドは、終わってから実行する
      run: async (line) => {
        await ready;
        return shell.run(line);
      },
    }),
  });
}
openBrowser();

const ready = (async () => {
  const { clientId, store, engine: created } = await bootstrap();
  engine = created;
  host = new ContainerHost(store, clientId);
  folders = await Folders.create({ engine, start, notify });
  const compose = await Compose.create({ engine, start, folders, notify });
  shell = new HostShell({
    engine,
    start,
    attach,
    openEditor,
    compose,
    builds: await Builds.create({ engine, notify }),
    files: { download: downloadFile, pick: pickFile },
    openFolder: async (container) => {
      if (container) return folders.reopen(container);
      const handle = await pickFolder();
      if (!handle) return 'キャンセルしました';
      return await isComposeProject(handle) ? compose.open(handle) : folders.open(handle);
    },
    logs: (name) => logs.get(name)?.join('\n'),
  });
  const credited = new Set(); // 実行環境の名前の表示は、開いてから1度だけにする
  onEvent((event) => {
    map.push(event);
    if (event.type === 'runtime.pull') notify(`${event.name} の実行環境を取得しています（${event.size}。初回だけです）`);
    if (event.type === 'runtime.start' && !credited.has(event.name)) {
      credited.add(event.name);
      notify(`${event.name} を起動しています（初回は約20MBを取得します）。Built with CheerpJ`);
    }
    if (event.type.startsWith('server.')) record(event);
    if (event.type.startsWith('container.')) refresh();
  });
  await resume();
  await refresh();
  await folders.resume();
  document.documentElement.dataset.ready = 'true';
})();
ready.catch((error) => notifyError(`起動できませんでした: ${error.message}`));
