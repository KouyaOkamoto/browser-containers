import { onEvent } from '../core/events.js';
import { appUrl } from '../runtime/service-worker-client.js';
import { bootstrap } from './bootstrap.js';
import { $, appendLog, attempt, button, coalesce, el, row, status } from './dom.js';
import { exitWatcher } from './exit-watcher.js';

let engine;

// noopenerで開くと別プロセスになりやすく、コンテナが暴走してもこの画面は固まりにくい
const openTab = (id) => window.open(appUrl(`container.html?id=${id}`), '_blank', 'noopener');

const watch = exitWatcher(({ name }) => {
  appendLog({ time: Date.now(), type: 'container.exit', container: name });
  refresh();
});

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
  ({ engine } = await bootstrap());
  navigator.storage.persist?.(); // 許可されなくても動作には影響しない
  onEvent((event) => {
    appendLog(event);
    if (/^(container|image)\./.test(event.type)) attempt(refresh);
  });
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
