// エディターのタブから、フォルダーを監視しているタブに「今すぐ写して」と頼む。
const CHANNEL = 'bc:folder';
const ACCEPT_TIMEOUT = 1000;
const FINISH_TIMEOUT = 15_000;

/** @returns 写し終えたら true。監視しているタブがなければ false */
export function requestSync(id) {
  const channel = new BroadcastChannel(CHANNEL);
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timer);
      channel.close();
      resolve(result);
    };
    let timer = setTimeout(() => finish(false), ACCEPT_TIMEOUT);
    channel.onmessage = ({ data }) => {
      if (data.requestId !== requestId) return;
      if (data.type === 'done') return finish(true);
      if (data.type === 'accepted') {
        clearTimeout(timer);
        // パッケージの取得などで長引いても、保存は待たせすぎない
        timer = setTimeout(() => finish(true), FINISH_TIMEOUT);
      }
    };
    channel.postMessage({ type: 'sync', id, requestId });
  });
}

/** @param findSync コンテナIDから、写す関数を返す。担当でなければ undefined */
export function serveSync(findSync) {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = async ({ data: { type, id, requestId } }) => {
    if (type !== 'sync') return;
    const sync = await findSync(id);
    if (!sync) return;
    channel.postMessage({ type: 'accepted', requestId });
    await sync();
    channel.postMessage({ type: 'done', requestId });
  };
}
