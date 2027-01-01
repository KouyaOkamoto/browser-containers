import { emit } from '../core/events.js';
import { runJob } from '../runtime/job.js';
import { pullRuntime } from './runtime.js';

const TIMEOUT = { run: 60_000, install: 180_000 };

/**
 * Pythonの仕事を1つ動かす。
 * @param type 'run' か 'install'。job-worker.js の jobs を参照
 * @param fs (method, ...args) => Promise。install では要らない
 */
export async function runPythonJob(type, { version, container = '', fs, ...options }) {
  await pullRuntime(version, { onPull: () => emit('runtime.pull', { name: 'Python', size: '約6MB' }) });
  return runJob(new URL('./job-worker.js', import.meta.url), { type, version, container, ...options },
    { fs, timeout: TIMEOUT[type], code: 'EPYTHON' });
}
