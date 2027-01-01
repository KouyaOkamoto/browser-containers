import { ContainerError } from '../core/errors.js';

/**
 * 専用のWorkerで、仕事を1つ動かす。終わったらWorkerごと片付ける。
 * @param url Workerのファイル。{ type: 'done', value } か { type: 'failed', message } を返すこと
 * @param message Workerに渡すもの。container には、通信の送信元になるコンテナの名前を入れる
 * @param fs コンテナのファイル (method, ...args) => Promise
 * @param timeout これだけたっても終わらなければ止める（ミリ秒）
 * @param type Workerの種類（'module' か 'classic'）
 * @param code 失敗したときのエラーの種類
 */
export async function runJob(url, message, { fs, timeout, code, type = 'module' }) {
  const workerUrl = new URL(url);
  workerUrl.search = new URLSearchParams({ container: message.container ?? '' });
  const worker = new Worker(workerUrl, { type, name: `job ${message.container ?? ''}` });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new ContainerError('ETIMEDOUT',
        `${timeout / 1000}秒たっても終わらないので、止めました`)), timeout);
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new ContainerError(code, event.message ?? 'Workerを起動できません'));
      };
      worker.onmessage = async ({ data }) => {
        if (data.type === 'done') resolve(data.value);
        else if (data.type === 'failed') reject(new ContainerError(code, data.message));
        else if (data.type === 'fs') {
          const result = await fs(data.method, ...data.args)
            .then((value) => ({ value }), ({ code: reason = 'EIO', message: text }) => ({ error: { code: reason, message: text } }));
          worker.postMessage({ type: 'fs-result', id: data.id, ...result });
        }
      };
      worker.postMessage(message);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
