import { onEvent } from '../core/events.js';
import { ContainerHost } from '../runtime/container-host.js';
import { appUrl } from '../runtime/service-worker-client.js';
import { bootstrap } from './bootstrap.js';
import { $, appendLog, attempt, button, coalesce, el, status } from './dom.js';
import { exitWatcher } from './exit-watcher.js';
import { experiments } from './experiments.js';
import { FlowDiagram } from './flow-diagram.js';
import { LayerDiagram } from './layer-diagram.js';

// 名前とイメージ名は同じ。付属の web は、api という名前のコンテナを呼ぶ
const NAMES = ['web', 'api'];

let engine;
let host;
let flow;
let layers;
let lastChange;
const here = new Set(); // このタブで動いているコンテナのID

const find = async (name) => (await engine.ps()).find((c) => c.name === name);

async function start(name) {
  const { id } = await find(name) ?? await engine.create({ name, image: name });
  await host.start(id, { onStop() { here.delete(id); refresh(); } });
  here.add(id);
  await refresh();
}

/** 別のタブで動いているコンテナを止め、このタブで動かし直す。書き込み層は引き継がれる。 */
async function moveHere({ id, name }) {
  await engine.stop(id);
  await start(name);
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
    await start(name);
  }
}

const watch = exitWatcher(() => refresh());

const refresh = coalesce(async () => {
  const all = await engine.ps();
  const containers = NAMES.map((name) => all.find((c) => c.name === name)).filter(Boolean);
  containers.filter((c) => c.running).forEach(watch);
  for (const name of NAMES) flow.setRunning(name, containers.some((c) => c.name === name && c.running));
  $('#containers').replaceChildren(...containers.map((c) => {
    const elsewhere = c.running && !here.has(c.id);
    const label = elsewhere ? '別のタブで実行中' : c.running ? '実行中' : '停止';
    const action = elsewhere ? button('このタブに移す', () => moveHere(c))
      : c.running ? button('stop', () => engine.stop(c.id))
        : button('start', () => start(c.name));
    const line = el('p', {}, el('strong', {}, c.name), ' ', status(c.running ? 'running' : 'stopped', label), ' ', action);
    line.dataset.container = c.name;
    return line;
  }), el('p', {}, button('最初からやり直す', reset)));
  if (containers.length) await layers.render(containers, lastChange);
});

async function runExperiment({ request, screen, stop }) {
  if (screen) {
    $('#screen').hidden = false;
    $('#screen iframe').src = appUrl('@web/8080/');
  } else if (stop) {
    const container = await find(stop);
    if (container) await engine.stop(container.id);
  } else {
    const [url, init] = request();
    const response = await fetch(url, init);
    $('#response').textContent = `${init?.method ?? 'GET'} ${url}\n${response.status}\n${await response.text()}`;
  }
}

await attempt(async () => {
  const { clientId, store, engine: created } = await bootstrap();
  engine = created;
  host = new ContainerHost(store, clientId);
  flow = new FlowDiagram($('#flow'), [
    { name: 'web', note: '画面を返す :8080' },
    { name: 'api', note: 'データを返す :3000' },
  ]);
  layers = new LayerDiagram($('#layers'), store);
  onEvent((event) => {
    appendLog(event);
    flow.push(event);
    if (event.type.startsWith('fs.')) lastChange = event;
    if (/^(fs|container)\./.test(event.type)) attempt(refresh);
  });
  for (const name of NAMES) {
    await start(name).catch((error) => {
      // 別のタブで実行中なら、止めずにそのまま図に出す
      if (error.code !== 'ERUNNING') throw error;
    });
  }
  await refresh();
  $('#experiments').replaceChildren(...experiments.map((experiment) => el('li', {},
    button(experiment.title, () => runExperiment(experiment)), el('p', {}, experiment.look))));
  document.documentElement.dataset.ready = 'true';
});
