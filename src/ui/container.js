import { onEvent } from '../core/events.js';
import { IdbStore } from '../core/store-idb.js';
import { ContainerHost } from '../runtime/container-host.js';
import { appUrl, connectServiceWorker } from '../runtime/service-worker-client.js';
import { $, appendLog, attempt, button, coalesce, el, row, status } from './dom.js';

const id = new URLSearchParams(location.search).get('id') ?? '';
const LABELS = { starting: '起動中', running: '実行中', stopped: '停止', failed: '起動できません' };
let host;
let container;

function setState(state) {
  $('#state').dataset.state = state;
  $('#state').textContent = LABELS[state];
  $('#stop').hidden = state !== 'running';
  $('#start').hidden = state !== 'stopped' && state !== 'failed';
}

const refresh = coalesce(async () => {
  if (!container) return;
  const { info } = container;
  $('#servers').replaceChildren(...container.servers().map(({ port, entry, state }) => row(
    el('a', { href: appUrl(`@${info.name}/${port}/`), target: '_blank', rel: 'noopener' }, String(port)),
    entry,
    status(state),
    [button('kill', () => container.killServer(port)), ' ',
      button('再起動', () => container.startServer(port))],
  )));
  const files = await container.fs.inspect();
  $('#files').replaceChildren(...files.filter((f) => f.type !== 'dir').map((file) => {
    const where = file.source === 'upper' ? '書き込み層'
      : file.source === 'volume' ? `ボリューム（${file.volume}）`
        : `レイヤー${info.layers.indexOf(file.layer) + 1}（${file.layer.slice(0, 8)}）`;
    const tr = row(file.path, file.type === 'whiteout' ? '-' : String(file.size),
      file.type === 'whiteout' ? '書き込み層で削除済み' : where);
    tr.className = file.type;
    return tr;
  }));
});

async function start() {
  setState('starting');
  await attempt(async () => {
    try {
      host ??= new ContainerHost(await IdbStore.open(), await connectServiceWorker());
      container = await host.start(id, {
        onStop() {
          setState('stopped');
          refresh();
          window.close(); // スクリプトで開いたタブだけ閉じられる。閉じなければstartで再開できる
        },
      });
      $('#name').textContent = document.title = container.info.name;
      setState('running');
      await refresh();
    } catch (error) {
      setState('failed');
      throw error;
    }
  });
}

onEvent((event) => {
  if (!container || event.container !== container.info.name) return;
  appendLog(event);
  if (/^(fs|server)\./.test(event.type)) refresh();
});
$('#stop').onclick = () => attempt(() => container.stop());
$('#start').onclick = start;
await start();
