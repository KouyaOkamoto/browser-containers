import { onEvent } from '../core/events.js';
import { ContainerHost } from '../runtime/container-host.js';
import { appUrl } from '../runtime/service-worker-client.js';
import { ContainerShell } from '../shell/container-shell.js';
import { HostShell } from '../shell/host-shell.js';
import { bootstrap } from './bootstrap.js';
import { $, coalesce } from './dom.js';
import { exitWatcher } from './exit-watcher.js';
import { FlowDiagram } from './flow-diagram.js';
import { Terminal } from './terminal.js';

// 初めて開いたときに用意するコンテナ。付属の web は、api という名前のコンテナを呼ぶ
const FIRST = ['web', 'api'];
// この画面で動かしていたコンテナのID。タブを閉じても残し、次に開いたときに動かし直す
const RESUME_KEY = 'bc:resume';
const BROWSER = 'browser'; // コンテナの外を操作するタブ

let engine;
let host;
let containers = [];
const terminal = new Terminal($('#terminal'));
const map = new FlowDiagram($('#map'), (name) => {
  if (name === BROWSER) openBrowser();
  else attach(containers.find((c) => c.name === name));
});

/** コンテナの中に入ったタブを開く。 */
function attach(container) {
  terminal.open(container.id, {
    label: container.name,
    createShell: () => new ContainerShell({ engine, container }),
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
      if (error.code !== 'ERUNNING') terminal.showError(BROWSER, error.message);
    });
  }
}

const watch = exitWatcher(() => refresh());

const refresh = coalesce(async () => {
  containers = await engine.ps();
  containers.filter((c) => c.running).forEach(watch);
  map.setContainers(containers.map(({ name, servers, running }) => ({
    name,
    running,
    ports: Object.keys(servers).map((port) => ({ port, href: appUrl(`@${name}/${port}/`) })),
  })));
  syncTabs();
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
  shell = new HostShell({ engine, start, attach });
  onEvent((event) => {
    map.push(event);
    if (event.type.startsWith('container.')) refresh();
  });
  await resume();
  await refresh();
  document.documentElement.dataset.ready = 'true';
})();
ready.catch((error) => terminal.showError(BROWSER, `起動できませんでした: ${error.message}`));
