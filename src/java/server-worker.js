// CheerpJは importScripts を使うので、module でないWorkerから始める。中身は ../runtime/server-worker.js にある。
const waiting = [];
self.onmessage = (event) => waiting.push(event);
import('../runtime/server-worker.js').then(
  // 読み込んだ側が onmessage を差し替えるので、それまでに届いた分を渡す
  () => waiting.forEach((event) => self.onmessage(event)),
  (error) => postMessage({ type: 'failed', message: `Javaを起動できません（${error.message}）` }),
);
