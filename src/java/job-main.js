// 1回だけ動かすJavaの処理。java と javac コマンドに使う。job-worker.js から読み込む。
import { WorkerFs } from '../runtime/worker-fs.js';
import { connectNetwork } from '../runtime/worker-network.js';
import { Jvm } from './jvm.js';

const fs = new WorkerFs();

async function run({ runtime, env, directory, args }) {
  let output = '';
  const jvm = new Jvm({
    workdir: directory, env, remote: (method, ...rest) => fs.call(method, ...rest), print: (text) => { output += text; },
  });
  await jvm.start(runtime);
  jvm.command(...args);
  const code = await jvm.exit;
  await jvm.save();
  return { code, output };
}

self.onmessage = async ({ data }) => {
  if (data.type === 'fs-result') return fs.settle(data);
  connectNetwork(data.container);
  try {
    postMessage({ type: 'done', value: await run(data) });
  } catch (error) {
    postMessage({ type: 'failed', message: error?.message ?? String(error) });
  }
};
