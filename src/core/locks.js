/**
 * コンテナの実行状態はWeb Locksだけで表す。タブがクラッシュしてもブラウザが解放する。
 *
 *   bc:run:<コンテナID>                実行権。取れなければ二重起動
 *   bc:alive:<コンテナID>:<Client ID>  応答できる状態。Service Workerが転送先のタブを知るのに使う
 *
 * ロック情報の clientId は、ChromiumではService WorkerのClient.idと一致しない。
 * そのため、Client IDをロック名に埋め込んでいる（docs/prototype-notes.md）。
 *
 * 2つに分けるのは、停止を待つ側（alive）が起動の判定（run）を邪魔しないようにするため。
 */
const ALIVE = 'bc:alive:';
export const runLock = (containerId) => `bc:run:${containerId}`;
export const aliveLock = (containerId, clientId) => `${ALIVE}${containerId}:${clientId}`;

/** 実行中のコンテナ: Map(コンテナID → { clientId, lockName }) */
export async function listAlive() {
  const { held } = await navigator.locks.query();
  const alive = new Map();
  for (const { name, mode } of held) {
    // 停止を待つ側は shared で取るので、除外する
    if (mode !== 'exclusive' || !name.startsWith(ALIVE)) continue;
    const [containerId, clientId] = name.slice(ALIVE.length).split(':');
    alive.set(containerId, { clientId, lockName: name });
  }
  return alive;
}

/** ロックを取り、解放する関数を返す。ifAvailableで取れなければ null。 */
export function acquire(name, options = {}) {
  return new Promise((resolve, reject) => {
    const settled = navigator.locks.request(name, options, (lock) => {
      if (!lock) return resolve(null);
      return new Promise((release) => {
        resolve(async () => {
          release();
          await settled;
        });
      });
    });
    settled.catch(reject);
  });
}

/** ロックを取っている間だけ task を実行する。 @param mode 'exclusive' | 'shared' */
export function withLock(name, mode, task) {
  return navigator.locks.request(name, { mode }, task);
}

/** 直前に閉じたタブの解放が遅れることがあるので、少しだけ待って取り直す。 */
export async function acquireRun(containerId) {
  for (let attempt = 0; ; attempt++) {
    const release = await acquire(runLock(containerId), { ifAvailable: true });
    if (release || attempt === 3) return release;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** コンテナの停止（正常終了でもクラッシュでも）を待つ。 */
export async function waitForExit(lockName, signal) {
  await navigator.locks.request(lockName, { mode: 'shared', signal }, () => {});
}
