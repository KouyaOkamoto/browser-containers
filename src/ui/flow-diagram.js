import { $, el } from './dom.js';

const SVG = 'http://www.w3.org/2000/svg';
const HOP_MS = 1100;
const MAX_QUEUE = 40;
const MAX_STEPS = 30;
const MAX_TITLE = 14; // 箱に収まる文字数（Service Worker がちょうど入る）
// Service Workerが自分で返すエラー。リクエストはコンテナまで届いていない
const STOPPED_AT_GATEWAY = new Set(['not-running', 'name-not-found']);
const GATEWAY = { id: 'gateway', x: 330, title: 'Service Worker' };
const BROWSER = { id: 'browser', x: 70, title: 'ブラウザ' };

const svg = (tag, attributes = {}, ...children) => {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.append(...children);
  return node;
};

/** Composeのコンテナは プロジェクト-サービス という名前なので、見分けの付く後ろ側を残す。 */
const shorten = (name, keepsEnd) => {
  if (name.length <= MAX_TITLE) return name;
  return keepsEnd ? `…${name.slice(1 - MAX_TITLE)}` : `${name.slice(0, MAX_TITLE - 1)}…`;
};

/**
 * net.request / net.response イベントを、起きた順に1つずつゆっくり再生する図。
 * 実際の通信は数ミリ秒で終わるため、そのままでは目で追えない。
 */
export class FlowDiagram {
  #root;
  #onOpen;
  #layout;
  #nodes = new Map();
  #token;
  #queue = [];
  #playing = false;

  /** @param onOpen 箱が押されたときに呼ばれる。ブラウザなら 'browser'、コンテナなら名前を渡す */
  constructor(root, onOpen) {
    this.#root = root;
    this.#onOpen = onOpen;
    this.#token = svg('g', { class: 'flow-token', visibility: 'hidden' },
      svg('rect', { x: -28, y: -12, width: 56, height: 24, rx: 12 }), svg('text', { y: 4 }));
  }

  /** @param containers 右側に並べる [{ name, project?, running, ports: [{ port, href }] }] */
  setContainers(containers) {
    const layout = JSON.stringify(containers.map(({ name, ports }) => [name, ports]));
    if (layout !== this.#layout) {
      this.#layout = layout;
      this.#draw(containers);
    }
    for (const { name, running } of containers) {
      this.#nodes.get(name).node.classList.toggle('stopped', !running);
    }
  }

  #draw(containers) {
    const height = Math.max(200, containers.length * 84);
    const gap = height / containers.length;
    this.#nodes.clear();
    const boxes = [
      { ...BROWSER, y: height / 2, ports: [] },
      { ...GATEWAY, y: height / 2, ports: [] },
      ...containers.map(({ name, project, ports }, i) => ({ id: name, title: name, project, x: 590, y: gap * (i + 0.5), ports })),
    ];
    const lines = boxes.filter((b) => b.id !== GATEWAY.id).map((b) => svg('line', {
      x1: GATEWAY.x, y1: height / 2, x2: b.x, y2: b.y, class: 'flow-line',
    }));
    const groups = boxes.map((box) => {
      const { x, y, title, ports } = box;
      const node = svg('g', { class: 'flow-node', transform: `translate(${x} ${y})` },
        this.#body(box),
        svg('g', { class: 'flow-port' }, ...ports.map(({ port, href }, i) => svg('a', {
          href, target: '_blank', rel: 'noopener', transform: `translate(${(i - (ports.length - 1) / 2) * 44} 17)`,
        }, svg('text', {}, `:${port}`)))));
      this.#nodes.set(box.id, { ...box, node });
      return node;
    });
    // 印は箱の後ろを通し、名前を隠さないようにする
    this.#root.replaceChildren(svg('svg', {
      viewBox: `0 0 660 ${height}`, role: 'group', 'aria-label': 'ブラウザとコンテナの間の通信',
    }, ...lines, this.#token, ...groups));
  }

  /** 箱の本体。ポートのリンクとは別に押せるよう、分けておく。 */
  #body({ id, title, project, ports }) {
    const shapes = [
      svg('title', {}, title),
      svg('rect', { x: -65, y: -30, width: 130, height: 60, rx: 8 }),
      svg('text', { y: ports.length ? -3 : 5, class: 'flow-title' }, shorten(title, project)),
    ];
    if (id === GATEWAY.id) return svg('g', {}, ...shapes);
    const body = svg('g', {
      class: 'flow-open', role: 'button', tabindex: 0, 'aria-label': `${title} のターミナルを開く`,
    }, ...shapes);
    body.onclick = () => this.#onOpen(id);
    body.onkeydown = (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      this.#onOpen(id);
    };
    return body;
  }

  push(event) {
    if (event.type !== 'net.request' && event.type !== 'net.response') return;
    this.#queue.push(event);
    if (this.#queue.length > MAX_QUEUE) this.#queue.shift();
    if (!this.#playing) this.#play();
  }

  async #play() {
    this.#playing = true;
    // 転送できなかった場合の応答は直後に届くので、少し待って経路を正しく描く
    await new Promise((resolve) => setTimeout(resolve, 60));
    while (this.#queue.length) await this.#step(this.#queue.shift());
    this.#token.setAttribute('visibility', 'hidden');
    for (const { node } of this.#nodes.values()) node.classList.remove('active');
    this.#playing = false;
  }

  async #step(event) {
    const { id, from = 'browser', container, port, method, path, status, error, ms } = event;
    const isRequest = event.type === 'net.request';
    const outcome = isRequest ? this.#queue.find((e) => e.id === id && e.type === 'net.response') : event;
    const reached = !STOPPED_AT_GATEWAY.has(outcome?.error);
    const repliedByContainer = reached && error !== 'timeout';

    const sender = from === 'browser' ? 'ブラウザ' : from;
    const target = `${container}:${port}`;
    const replier = repliedByContainer ? target : 'Service Worker';
    const text = isRequest
      ? `${sender} → ${reached ? target : 'Service Worker'}　${method} ${path}`
      : `${replier} → ${sender}　${status}${error ? `（${error}）` : ''}　${ms}ms`;
    const failed = status >= 400;
    const kind = isRequest ? 'request' : failed ? 'failed' : 'ok';
    const item = el('li', { className: kind }, text);
    $('#steps').prepend(item);
    while ($('#steps').children.length > MAX_STEPS) $('#steps').lastChild.remove();

    const ends = [from.split(':')[0], 'gateway'];
    if (isRequest ? reached : repliedByContainer) ends.push(container);
    const stops = (isRequest ? ends : ends.reverse()).map((name) => this.#nodes.get(name)).filter(Boolean);
    await this.#move(stops, kind, isRequest ? method : String(status));
  }

  async #move(stops, kind, label) {
    if (document.hidden || stops.length < 2) return;
    for (const { node } of this.#nodes.values()) node.classList.remove('active');
    for (const { node } of stops) node.classList.add('active');
    this.#token.lastChild.textContent = label;
    this.#token.setAttribute('class', `flow-token ${kind}`);
    this.#token.setAttribute('visibility', 'visible');
    const frames = stops.map(({ x, y }) => ({ transform: `translate(${x}px, ${y}px)` }));
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // 動きを減らす設定では、経路の強調だけを見せる
    const animation = this.#token.animate(reduced ? [frames.at(-1), frames.at(-1)] : frames, {
      duration: reduced ? 300 : HOP_MS, easing: 'ease-in-out', fill: 'forwards',
    });
    // 途中で裏に回ると完了が大きく遅れるため、時間でも打ち切る
    await Promise.race([animation.finished.catch(() => {}), new Promise((r) => setTimeout(r, HOP_MS + 300))]);
  }
}
