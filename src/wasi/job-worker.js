// 1回だけ動かす .wasm のためのWorker。
import { WorkerFs } from '../runtime/worker-fs.js';
import { MemoryFs } from './memory-fs.js';
import { concat, runProgram } from './server.js';
import { compileWasi } from './wasi.js';

const fs = new WorkerFs();
const remote = (method, ...args) => fs.call(method, ...args);

async function run({ path, args, env, directory }) {
  const module = await compileWasi(await remote('readFile', path));
  const output = [];
  const problems = [];
  const files = new MemoryFs({ remote, onError: (file, error) => problems.push(`ファイルを保存できません: ${file}（${error.message}）\n`) });
  await files.load();
  const { code, message } = runProgram({
    module, args, env: { PWD: directory, ...env }, root: files.root, cwd: files.find(directory), write: (fd, bytes) => output.push(bytes),
  });
  await files.save();
  return { code, output: new TextDecoder().decode(concat(output)) + (message ? `${message}\n` : '') + problems.join('') };
}

self.onmessage = async ({ data }) => {
  if (data.type === 'fs-result') return fs.settle(data);
  try {
    postMessage({ type: 'done', value: await run(data) });
  } catch (error) {
    postMessage({ type: 'failed', message: error?.message ?? String(error) });
  }
};
