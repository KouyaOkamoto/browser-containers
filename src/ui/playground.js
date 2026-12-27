import { onEvent } from '../core/events.js';
import { ContainerHost } from '../runtime/container-host.js';
import { appUrl } from '../runtime/service-worker-client.js';
import { Shell } from '../shell.js';
import { bootstrap } from './bootstrap.js';
import { $, appendLog, attempt, button, coalesce, el, status } from './dom.js';
import { exitWatcher } from './exit-watcher.js';
import { experiments } from './experiments.js';
import { FlowDiagram } from './flow-diagram.js';
import { LayerDiagram } from './layer-diagram.js';
import { Terminal } from './terminal.js';

// 最初に用意するコンテナ。名前とイメージ名は同じ。付属の web は、api という名前のコンテナを呼ぶ
const NAMES = ['web', 'api'];
const ROLES = { web: '画面を返す', api: 'データを返す' };

let engine;
let host;
let flow;
let layers;
let terminal;
let lastChange;
const here = new Set(); // このタブで動いているコンテナのID

const find = async (name) => (await engine.ps()).find((c) => c.name === name);

/** このタブで起動する。 */
async function start(id) {
  await host.start(id, { onStop() { here.delete(id); refresh(); } });
  here.add(id);
  await refresh();
}

async function prepare(name) {
  const { id } = await find(name) ?? await engine.create({ name, image: name });
  await start(id);
}

/** 別のタブで動いているコンテナを止め、このタブで動かし直す。書き込み層は引き継がれる。 */
async function moveHere({ id }) {
  await engine.stop(id);
  await start(id);
}

async function reset() {
  if (!confirm('web と api を削除して作り直します。追加したデータは消えます。よろしいですか？')) return;
  $('#screen').hidden = true;
  $('#screen iframe').removeAttribute('src');
  for (const name of NAMES) {
    const container = await find(name);
    if (container) {
      await engine.stop(container.id);
      await engine.rm(container.id);
    }
    await prepare(name);
  }
}

const watch = exitWatcher(() => refresh());

const refresh = coalesce(async () => {
  const rank = ({ name }) => (NAMES.includes(name) ? NAMES.indexOf(name) : NAMES.length);
  const containers = (await engine.ps()).sort((a, b) => rank(a) - rank(b));
  containers.filter((c) => c.running).forEach(watch);
  flow.setContainers(containers.map(({ name, image, servers, running }) => ({
    name, running, note: `${ROLES[image] ?? image} :${Object.keys(servers).join(' :')}`,
  })));
  $('#containers').replaceChildren(...containers.map((c) => {
    const elsewhere = c.running && !here.has(c.id);
    const label = elsewhere ? '別のタブで実行中' : c.running ? '実行中' : '停止';
    const action = elsewhere ? button('このタブに移す', () => moveHere(c))
      : c.running ? button('stop', () => engine.stop(c.id))
        : button('start', () => start(c.id));
    const line = el('p', {}, el('strong', {}, c.name), ' ', status(c.running ? 'running' : 'stopped', label), ' ', action);
    line.dataset.container = c.name;
    return line;
  }), el('p', {}, button('最初からやり直す', reset)));
  await layers.render(containers, lastChange);
});

async function runExperiment({ command, screen }) {
  if (screen) {
    $('#screen').hidden = false;
    $('#screen iframe').src = appUrl('@web/8080/');
  } else {
    const { output } = await terminal.run(command);
    $('#response').textContent = `$ ${command}\n${output}`;
  }
}

await attempt(async () => {
  const { clientId, store, engine: created } = await bootstrap();
  engine = created;
  host = new ContainerHost(store, clientId);
  flow = new FlowDiagram($('#flow'));
  layers = new LayerDiagram($('#layers'), store);
  terminal = new Terminal({
    output: $('#terminal-output'), form: $('#terminal-form'), shell: new Shell({ engine, start }),
  });
  $('#terminal').ontoggle = () => {
    if ($('#terminal').open) $('#terminal-form').elements.namedItem('command').focus();
  };
  onEvent((event) => {
    appendLog(event);
    flow.push(event);
    if (event.type.startsWith('fs.')) lastChange = event;
    if (/^(fs|container)\./.test(event.type)) attempt(refresh);
  });
  for (const name of NAMES) {
    await prepare(name).catch((error) => {
      // 別のタブで実行中なら、止めずにそのまま図に出す
      if (error.code !== 'ERUNNING') throw error;
    });
  }
  await refresh();
  $('#experiments').replaceChildren(...experiments.map((experiment) => el('li', {},
    button(experiment.title, () => runExperiment(experiment)),
    ...(experiment.command ? [el('code', {}, experiment.command)] : []),
    el('p', {}, experiment.look))));
  document.documentElement.dataset.ready = 'true';
});
