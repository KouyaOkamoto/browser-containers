const SETTLE_MS = 150;
const POLL_MS = 1500;

/**
 * フォルダーの変更を知らせる。何が変わったかは伝えないので、呼ばれた側で調べ直す。
 * FileSystemObserver がないブラウザでは、一定間隔で呼ぶ。
 * @returns 監視をやめる関数
 */
export async function watchFolder(directory, onChange) {
  let timer;
  let poll;
  // 1回の保存で何度も通知が来るので、落ち着いてから1度だけ呼ぶ
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, SETTLE_MS);
  };
  const startPolling = () => { poll ??= setInterval(onChange, POLL_MS); };

  let observer;
  if ('FileSystemObserver' in globalThis) {
    observer = new FileSystemObserver((records) => {
      if (records.some((record) => record.type === 'errored')) startPolling();
      changed();
    });
    await observer.observe(directory, { recursive: true }).catch(startPolling);
  } else {
    startPolling();
  }
  // 通知を取りこぼしても、エディタから戻ってきたときには追いつけるようにする
  addEventListener('focus', changed);
  return () => {
    clearTimeout(timer);
    clearInterval(poll);
    observer?.disconnect();
    removeEventListener('focus', changed);
  };
}
