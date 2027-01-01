import { ContainerError } from '../core/errors.js';
import { emit } from '../core/events.js';
import { pullRuntime } from './runtime.js';

const TIMEOUT = { run: 60_000, install: 180_000 };

/**
 * 専用のWorkerで、Pythonの仕事を1つ動かす。終わったらWorkerごと片付ける。
 * @param type 'run' か 'install'。job-worker.js の jobs を参照
 * @param fs (method, ...args) => Promise。install では要らない
 */
export async function runPythonJob(type, { version, container = '', fs, ...options }) {
  await pullRuntime(version, { onPull: () => emit('runtime.pull', { name: 'Python' }) });
  const url = new URL('./job-worker.js', import.meta.url);
  url.search = new URLSearchParams({ container });
  const worker = new Worker(url, { type: 'module', name: `python ${container}` });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new ContainerError('ETIMEDOUT',
        `${TIMEOUT[type] / 1000}秒たっても終わらないので、止めました`)), TIMEOUT[type]);
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new ContainerError('EPYTHON', event.message ?? 'Workerを起動できません'));
      };
      worker.onmessage = async ({ data }) => {
        if (data.type === 'done') resolve(data.value);
        else if (data.type === 'failed') reject(new ContainerError('EPYTHON', data.message));
        else if (data.type === 'fs') {
          const result = await fs(data.method, ...data.args)
            .then((value) => ({ value }), ({ code = 'EIO', message }) => ({ error: { code, message } }));
          worker.postMessage({ type: 'fs-result', id: data.id, ...result });
        }
      };
      worker.postMessage({ type, version, container, ...options });
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
