export const $ = (selector) => document.querySelector(selector);

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

export const row = (...cells) => el('tr', {}, ...cells.map((cell) => el('td', {}, ...[cell].flat())));

export function status(state, label = state) {
  const node = el('span', {}, label);
  node.dataset.state = state;
  return node;
}

/** 失敗したら画面に出す。 */
export async function attempt(action) {
  $('#message').textContent = '';
  try {
    await action();
  } catch (error) {
    console.error(error);
    $('#message').textContent = error.message;
  }
}

export const button = (label, action) => el('button', { type: 'button', onclick: () => attempt(action) }, label);

const LOG_LIMIT = 200;

export function appendLog({ time, type, container, id, ...detail }) {
  const log = $('#log');
  const details = Object.entries(detail)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      const short = key === 'layers' || key === 'layer' ? [value].flat().map((id) => id.slice(0, 8)) : value;
      return `${key}=${short}`;
    });
  const clock = new Date(time).toLocaleTimeString('ja-JP');
  log.prepend(el('li', {}, [clock, type, container, ...details].filter(Boolean).join(' ')));
  while (log.children.length > LOG_LIMIT) log.lastChild.remove();
}

/** 続けて呼ばれても1回にまとめ、実行中に呼ばれたら終わってからもう1回だけ行う。 */
export function coalesce(task) {
  let running = false;
  let again = false;
  return async function run() {
    if (running) { again = true; return; }
    running = true;
    try {
      do { again = false; await task(); } while (again);
    } finally {
      running = false;
    }
  };
}
