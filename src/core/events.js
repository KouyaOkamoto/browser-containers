/**
 * 基盤の中で起きたことを、全タブとService Workerに知らせる。
 * 教材として内部の動きを見せるためのもので、これに依存して動く処理は作らないこと。
 *
 * イベント: { time, type, container?, ...詳細 }
 */
const channel = new BroadcastChannel('bc:events');
const listeners = new Set();

channel.onmessage = ({ data }) => { for (const listener of listeners) listener(data); };

export function emit(type, detail = {}) {
  const event = { time: Date.now(), type, ...detail };
  channel.postMessage(event);
  for (const listener of listeners) listener(event);
}

export function onEvent(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
