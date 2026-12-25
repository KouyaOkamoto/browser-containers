import { definitions } from '../../images/index.js';
import { onEvent } from '../core/events.js';
import { waitForExit } from '../core/locks.js';
import { IdbStore } from '../core/store-idb.js';
import { Engine } from '../engine.js';
import { appUrl, connectServiceWorker } from '../runtime/service-worker-client.js';
import { $, appendLog, attempt, button, coalesce, el, row, status } from './dom.js';

let engine;
const watching = new Set();

// noopenerで開くと別プロセスになりやすく、コンテナが暴走してもこの画面は固まりにくい
const openTab = (id) => window.open(appUrl(`container.html?id=${id}`), '_blank', 'noopener');

function watch({ name, lockName }) {
  if (watching.has(lockName)) return;
  watching.add(lockName);
  waitForExit(lockName).then(() => {
    watching.delete(lockName);
    appendLog({ time: Date.now(), type: 'container.exit', container: name });
    refresh();
  });
}

const refresh = coalesce(async () => {
  const [containers, images] = await Promise.all([engine.ps(), engine.images()]);
  containers.filter((c) => c.running).forEach(watch);
  $('#containers').replaceChildren(...containers.map((c) => {
    const actions = c.running
      ? [button('stop', () => engine.stop(c.id))]
      : [button('start', () => openTab(c.id)), button('rm', () => engine.rm(c.id))];
    actions.push(button('commit', async () => {
      const ref = prompt('新しいイメージの名前', `${c.name}-v2`);
      if (ref) await engine.commit(c.id, ref);
    }));
    const tr = row(
      c.name,
      c.image,
      Object.keys(c.servers).join(', '),
      status(c.running ? 'running' : 'stopped', c.running ? '実行中' : '停止'),
      actions.flatMap((node) => [node, ' ']),
    );
    tr.dataset.container = c.name;
    return tr;
  }));
  const select = $('#run').image;
  const selected = select.value || 'api';
  const runnable = images.filter((image) => Object.keys(image.servers).length);
  select.replaceChildren(...runnable.map(({ ref }) => el('option', { selected: ref === selected }, ref)));
});

await attempt(async () => {
  await connectServiceWorker();
  engine = new Engine(await IdbStore.open());
  navigator.storage.persist?.(); // 許可されなくても動作には影響しない
  onEvent((event) => {
    appendLog(event);
    if (/^(container|image)\./.test(event.type)) attempt(refresh);
  });
  for (const definition of definitions) await engine.build(definition);
  await refresh();

  const form = $('#run');
  const nameInput = form.elements.namedItem('name');
  nameInput.value = form.image.value;
  form.image.onchange = () => { nameInput.value = form.image.value; };
  form.onsubmit = (event) => {
    event.preventDefault();
    attempt(async () => {
      const { id } = await engine.create({ name: nameInput.value, image: form.image.value });
      openTab(id);
    });
  };
  $('#request').onsubmit = (event) => {
    event.preventDefault();
    const { method, url, body } = event.target.elements;
    attempt(async () => {
      const response = await fetch(url.value, {
        method: method.value,
        body: method.value === 'GET' ? undefined : body.value,
      });
      $('#response').textContent = `${response.status}\n${await response.text()}`;
    });
  };
  document.documentElement.dataset.ready = 'true';
});
