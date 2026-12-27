import { describeLayers } from '../core/layer-view.js';
import { $, el } from './dom.js';

const STATUS_NOTE = { overridden: '上書きされて見えない', deleted: '削除されて見えない', marker: '削除の印' };

/** 保存領域にある表だけから描くので、コンテナがどのタブで動いていても使える。 */
export class LayerDiagram {
  #root;
  #store;

  constructor(root, store) {
    this.#root = root;
    this.#store = store;
  }

  /** @param changed 直前に変わった場所 { container, path }（強調表示する） */
  async render(containers, changed) {
    if (!containers.length) {
      this.#root.replaceChildren();
      return;
    }
    const stacks = await Promise.all(containers.map(async (container) => {
      const layers = await Promise.all(container.layers.map((id) => this.#store.getLayer(id)));
      const upper = await this.#store.listUpper(container.id);
      return { container, views: describeLayers([...layers.map((l) => l.entries), upper]) };
    }));

    let shared = 0;
    const [first, ...others] = containers;
    while (others.length && first.layers[shared]
      && others.every((c) => c.layers[shared] === first.layers[shared])) shared++;

    this.#root.style.setProperty('--columns', containers.length);
    this.#root.replaceChildren(
      ...stacks.map((stack) => this.#column(stack, containers, shared, changed)),
      ...Array.from({ length: shared }, (_, i) => this.#shared(stacks, shared - 1 - i)),
    );
  }

  #column({ container, views }, containers, shared, changed) {
    const column = el('div', { className: 'layer-column' });
    column.dataset.container = container.name;
    const changedPath = changed?.container === container.name ? changed.path : undefined;
    column.append(this.#box(`${container.name} の書き込み層`, 'upper', views.at(-1).map((entry) => (
      this.#file(entry, container, entry.path === changedPath)
    )), 'まだ何も書かれていません'));
    for (let i = container.layers.length - 1; i >= shared; i--) {
      const id = container.layers[i];
      // 全員ではなく、一部のコンテナとだけ共有していることもある
      const sharers = containers.filter((c) => c !== container && c.layers.includes(id)).map((c) => c.name);
      const owner = sharers.length
        ? `${container.name} のレイヤー ― ${sharers.join('、')} と共有`
        : `${container.name} だけのレイヤー`;
      column.append(this.#box(`${owner}（${id.slice(0, 8)}）`, 'image',
        views[i].map((entry) => this.#file(entry, container))));
    }
    return column;
  }

  #shared(stacks, index) {
    const id = stacks[0].container.layers[index];
    const box = this.#box(`共有レイヤー（${id.slice(0, 8)}）― 全コンテナで共有、読み取り専用`, 'shared',
      stacks[0].views[index].map((entry, i) => {
        const hidden = stacks
          .map(({ container, views }) => ({ name: container.name, status: views[index][i].status }))
          .filter(({ status }) => STATUS_NOTE[status] && status !== 'marker')
          .map(({ name, status }) => `${name} からは${STATUS_NOTE[status]}`);
        return this.#file({ ...entry, status: 'visible' }, null, false, hidden.join('、'));
      }));
    return box;
  }

  #box(title, kind, files, emptyText = '') {
    const list = files.filter(Boolean);
    return el('div', { className: `layer ${kind}` }, el('h3', {}, title),
      list.length ? el('ul', {}, ...list) : el('p', {}, emptyText));
  }

  #file(entry, container, changed = false, note = STATUS_NOTE[entry.status]) {
    // ディレクトリはファイルのパスから分かるので省く
    if (entry.type === 'dir') return null;
    const label = entry.type === 'whiteout'
      ? el('span', {}, entry.path)
      : el('button', { type: 'button', onclick: () => this.#show(entry, container) }, entry.path);
    const item = el('li', { className: `${entry.status}${changed ? ' changed' : ''}` }, label);
    if (note) item.append(' ', el('small', {}, note));
    item.dataset.path = entry.path;
    return item;
  }

  async #show(entry, container) {
    const body = entry.hash
      ? await this.#store.getBlob(entry.hash)
      : await this.#store.getUpperBody(container.id, entry.path);
    const where = entry.hash ? '読み取り専用レイヤー' : `${container.name} の書き込み層`;
    $('#file-title').textContent = `${entry.path}（${where}）`;
    $('#file-body').textContent = body ? new TextDecoder().decode(body) : '（すでに変わっています）';
    $('#file').hidden = false;
  }
}
