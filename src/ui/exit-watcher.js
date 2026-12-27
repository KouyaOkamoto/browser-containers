import { waitForExit } from '../core/locks.js';

/** 実行中のコンテナを渡すと、停止したときに1度だけ onExit(コンテナ) を呼ぶ関数を作る。 */
export function exitWatcher(onExit) {
  const watching = new Set();
  return (container) => {
    const { lockName } = container;
    if (watching.has(lockName)) return;
    watching.add(lockName);
    waitForExit(lockName).then(() => {
      watching.delete(lockName);
      onExit(container);
    });
  };
}
