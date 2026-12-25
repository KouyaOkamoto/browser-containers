const SCOPE = new URL('../../', import.meta.url);

/** アプリの置き場所を基準にしたURL。サブパスで配信しても動く。 */
export const appUrl = (path) => new URL(path, SCOPE).href;

function ask(worker, type) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => resolve(data);
    worker.postMessage({ type }, [port2]);
  });
}

/**
 * Service Workerを登録し、このタブが管理下に入るのを待つ。
 * 強制再読み込みしたページは管理下から外れるので、claimを頼んで戻す。
 * @returns このタブのClient ID
 */
export async function connectServiceWorker() {
  const { serviceWorker } = navigator;
  if (!serviceWorker) throw new Error('Service Workerが使えません。localhostかHTTPSで開いてください');
  await serviceWorker.register(appUrl('sw.js'), { type: 'module', scope: SCOPE.href });
  const { active } = await serviceWorker.ready;
  if (!serviceWorker.controller) {
    const changed = new Promise((resolve) => {
      serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    });
    await ask(active, 'claim');
    if (!serviceWorker.controller) await changed;
  }
  return ask(serviceWorker.controller, 'whoami');
}
