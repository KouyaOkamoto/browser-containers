// 1回だけ動かすPythonのためのWorker。python コマンドと、パッケージの取得に使う。
import { WorkerFs } from '../runtime/worker-fs.js';
import { connectNetwork } from '../runtime/worker-network.js';
import { describeError, startPython } from './interpreter.js';
import { packagesUrl } from './runtime.js';

const fs = new WorkerFs();
const remote = (method, ...args) => fs.call(method, ...args);

const jobs = {
  async run({ version, env, directory, args }) {
    let output = '';
    const python = await startPython({ version, remote, env, print: (text) => { output += `${text}\n`; } });
    python.bridge('setup')(directory);
    const code = await python.bridge('run_script')(python.pyodide.toPy(args), directory);
    await python.files.save();
    return { output, code };
  },

  /** @returns {{ lock, files: { 名前: Uint8Array } }} コンテナに入れるもの */
  async install({ version, requirements }) {
    const python = await startPython({ version, print: () => {} });
    await python.pyodide.loadPackage('micropip', { messageCallback() {} });
    let result;
    try {
      result = (await python.bridge('install')(python.pyodide.toPy(requirements))).toJs();
    } catch (error) {
      throw new Error(describeError(python, error));
    }
    const [frozen, names] = result;
    const { info, packages } = JSON.parse(frozen);
    const byName = new Map(Object.values(packages).map((entry) => [entry.name.toLowerCase().replace(/[-_.]+/g, '-'), entry]));
    const lock = { info, packages: {} };
    const files = {};
    await Promise.all(names.map(async (name) => {
      const key = name.toLowerCase().replace(/[-_.]+/g, '-');
      const entry = byName.get(key);
      const url = new URL(entry.file_name, packagesUrl(version));
      const response = await fetch(url, { integrity: `sha256-${btoa(entry.sha256.match(/../g).map((hex) => String.fromCharCode(parseInt(hex, 16))).join(''))}` });
      if (!response.ok) throw new Error(`${name} を取得できません（HTTP ${response.status}）`);
      const file = decodeURIComponent(url.pathname.split('/').at(-1));
      files[file] = new Uint8Array(await response.arrayBuffer());
      lock.packages[key] = { ...entry, file_name: file };
    }));
    return { lock, files };
  },
};

self.onmessage = async ({ data }) => {
  if (data.type === 'fs-result') return fs.settle(data);
  connectNetwork(data.container);
  try {
    postMessage({ type: 'done', value: await jobs[data.type](data) });
  } catch (error) {
    postMessage({ type: 'failed', message: error?.message ?? String(error) });
  }
};
