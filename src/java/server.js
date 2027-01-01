import { Jvm } from './jvm.js';
import { readRuntime, targetOf } from './runtime.js';

/**
 * Javaのサーバーを起動する。JavaScriptのサーバーと同じ { fetch } の形で返す。
 * @param remote コンテナのファイル (method, ...args) => Promise
 * @returns {{ start(): Promise<void>, fetch(request): Promise<Response>, onFileChange(path): void }}
 *   start は、起動のほか、プログラムだけを最初から動かし直すときにも使う
 */
export async function startJavaServer({ entry, container, port, env, workdir = '/', remote, log }) {
  const directory = entry.startsWith(`${workdir}/`) ? workdir : entry.slice(0, entry.lastIndexOf('/')) || '/';
  const runtime = await readRuntime({
    exists: (path) => remote('exists', path), readFile: (path, encoding) => remote('readFile', path, encoding),
  });
  let onListening = () => {};
  let line = ''; // まだ改行まで届いていない出力
  let errors; // 起動している間のエラーの出力。失敗したら、その理由として見せる
  const print = (text, isError) => {
    if (isError && errors !== undefined) {
      errors += text;
      return;
    }
    const at = text.lastIndexOf('\n');
    if (at >= 0) log(line + text.slice(0, at));
    line = at >= 0 ? text.slice(at + 1) : line + text;
  };
  const jvm = new Jvm({ workdir: directory, remote, env, print, onListening: (opened) => onListening(opened) });
  await jvm.start(runtime);

  return {
    async start() {
      errors = '';
      const listening = new Promise((resolve) => { onListening = (opened) => { if (opened === port) resolve('listening'); }; });
      const ended = jvm.command('serve', targetOf(entry, directory)).then((isOk) => (isOk ? 'ended' : 'failed'));
      const exited = jvm.exit.then(() => 'exited');
      let result = await Promise.race([listening, ended, exited]);
      // main が返った直後に、別のスレッドが待ち受けを始めることがある
      if (result === 'ended') result = await Promise.race([listening, new Promise((resolve) => { setTimeout(resolve, 1000, 'ended'); })]);
      const reason = errors.trimEnd();
      errors = undefined;
      if (line) print('\n');
      if (result === 'failed') throw new Error(reason || '起動できませんでした');
      if (reason) log(reason);
      if (result === 'listening') return;
      const others = jvm.ports;
      throw new Error(others.length
        ? `プログラムは ${others.join('、')} 番で待ち受けていますが、コンテナの設定は ${port} 番です。どちらかに合わせてください`
        : `HttpServer が ${port} 番で待ち受けを始めないまま、main が終わりました`);
    },
    onFileChange: (path) => jvm.markChanged(path),
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const { status, headers, body } = await jvm.request(port, {
        method: request.method, path: pathname + search, body: await request.arrayBuffer(),
        headers: [...request.headers, ['host', `${container}:${port}`]],
      });
      return new Response([101, 204, 205, 304].includes(status) ? null : body, { status, headers });
    },
  };
}
