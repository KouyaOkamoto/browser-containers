import { ContainerError } from '../core/errors.js';
import { normalizePath } from '../core/overlay-fs.js';
import { usage } from '../shell/parse.js';
import { readRuntime } from './runtime.js';

// 表示は、CheerpJを無料で使うための条件
export const CREDIT = 'Built with CheerpJ';
const TIMEOUT = 120_000; // 初回は、実行環境の取得も含む

/** @param args 'run' か 'javac' と、それに続く引数 */
async function runJavaJob({ runtime, args, ...options }) {
  const { runJob } = await import('../runtime/job.js');
  const { fs, ...message } = options;
  return runJob(new URL('./job-worker.js', import.meta.url), { runtime, args, ...message }, { fs, timeout: TIMEOUT, code: 'EJAVA', type: 'classic' });
}

const WARM_UP = new Map([
  ['/app/Main.java', `import com.sun.net.httpserver.HttpServer;
public class Main { public static void main(String[] args) { System.out.println(HttpServer.class.getSimpleName()); } }`],
]);

/** 1度動かして、よく使う部品をブラウザのキャッシュに入れておく。 */
export async function warmUp(runtime) {
  const files = { // この1ファイルだけのコンテナの代わり
    readTree: () => [...WARM_UP.keys()].map((path) => ({ path, type: 'file' })),
    readFile: (path) => new TextEncoder().encode(WARM_UP.get(path)),
  };
  const { code, output } = await runJavaJob({
    runtime, container: '', env: {}, directory: '/app', args: ['run', 'Main.java'], fs: async (method, ...rest) => files[method](...rest),
  });
  if (code) throw new ContainerError('EJAVA', output);
}

/** 'src/*.java' のような書き方を、あるファイルの名前に直す。 */
async function expand(words, fs, cwd) {
  const found = await Promise.all(words.map(async (word) => {
    if (!/(^|\/)\*\.java$/.test(word)) return [word];
    const directory = word.slice(0, -'*.java'.length);
    const names = (await fs('readdir', normalizePath(`${cwd}/${directory}`))).map((entry) => entry.name ?? entry);
    const matched = names.filter((name) => name.endsWith('.java')).map((name) => directory + name);
    if (!matched.length) throw new ContainerError('ENOENT', `ファイルがありません: ${word}`);
    return matched;
  }));
  return found.flat();
}

/** コンテナの中の java と javac コマンド。 */
export async function java(name, args, { engine, container, cwd }) {
  const fs = (method, ...rest) => engine.fs(container.id, method, ...rest);
  const runtime = await readRuntime({ exists: (path) => fs('exists', path), readFile: (...rest) => fs('readFile', ...rest) });
  if (!runtime) throw new ContainerError('ENOJAVA', `このコンテナには ${name} がありません。run java か、Dockerfile の FROM java で使えます`);
  if (['-version', '--version'].includes(args[0])) return `${name} ${runtime.java}（${CREDIT} ${runtime.cheerpj}）`;
  const words = [...args];
  if (name === 'java') {
    // クラスは、いつも作業フォルダーと lib/ のjarから探す
    if (['-cp', '-classpath', '--class-path'].includes(words[0])) words.splice(0, 2);
    if (words[0] === '-jar') throw new ContainerError('ENOSYS', '-jar には対応していません。jar を lib/ に置き、java クラス名 の形で使ってください');
  }
  if (!words.length || (name === 'java' && words[0].startsWith('-'))) throw usage(name === 'java' ? 'java Main.java か java クラス名' : 'javac ファイル.java …');
  if (/^\/|(^|\/)\.\.(\/|$)/.test(words[0])) throw new ContainerError('ENOSYS', '作業フォルダーの中のファイルを、/ から始めずに指定してください。cd で移れます');
  if (name === 'java' && words[0].endsWith('.java')) await fs('stat', normalizePath(`${cwd}/${words[0]}`));
  const { code, output } = await runJavaJob({
    runtime, container: container.name, fs, env: container.env ?? {}, directory: cwd,
    args: name === 'java' ? ['run', ...words] : ['javac', ...await expand(words, fs, cwd)],
  });
  if (code) throw new ContainerError('EEXIT', `${output}（終了コード ${code}）`);
  return output;
}
