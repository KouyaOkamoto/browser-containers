import { ContainerError } from '../core/errors.js';
import { normalizePath } from '../core/overlay-fs.js';

const TIMEOUT = 60_000;

/** コンテナの中の .wasm を、コマンドとして動かす。 @param command './app.wasm' のようなパス */
export async function wasm(command, args, { engine, container, cwd }) {
  const fs = (method, ...rest) => engine.fs(container.id, method, ...rest);
  const path = normalizePath(command.startsWith('/') ? command : `${cwd}/${command}`);
  await fs('stat', path);
  const { runJob } = await import('../runtime/job.js');
  const { code, output } = await runJob(new URL('./job-worker.js', import.meta.url), {
    container: container.name, path, args: [command, ...args], env: container.env ?? {}, directory: cwd,
  }, { fs, timeout: TIMEOUT, code: 'EWASI' });
  if (code) throw new ContainerError('EEXIT', `${output}（終了コード ${code}）`);
  return output;
}
