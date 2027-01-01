import { ContainerError } from '../core/errors.js';
import { normalizePath } from '../core/overlay-fs.js';
import { npm } from '../npm/cli.js';
import { curl } from './curl.js';
import { parseOptions, tokenize, usage } from './parse.js';

const HELP = `使えるコマンド
  ls [-l] [パス]   cat パス   cd [パス]   pwd
  rm [-r] パス     mkdir [-p] パス
  edit [パス]      別タブのエディターで開く
  echo 文字        結果は > パス で書き込み、>> パス で追記できる
  curl [-i] [-X メソッド] [-H "名前: 値"] [-d 本文] http://コンテナ:ポート/パス
                   localhost はこのコンテナ自身を指す
  env              環境変数の一覧。$NAME と書くと値に置き換わる
  npm install [パッケージ]   npm uninstall パッケージ   npm ls
  python ファイル名   python -c "コード"   pip install [-r ファイル] [パッケージ]
                   python のイメージから作ったコンテナで使える
  java ファイル.java   java クラス名   javac ファイル.java …
                   java のイメージから作ったコンテナで使える（Built with CheerpJ）
  ./ファイル.wasm [引数]   WASI向けに作ったプログラムを動かす
  A && B           Aが成功したらBを実行する
  clear            表示を消す
  exit             このタブを閉じる`;

const HOST_COMMANDS = ['docker', 'ps', 'images', 'run', 'start', 'stop', 'commit', 'exec'];

/** コンテナの中のターミナル。現在のディレクトリを持つ。 */
export class ContainerShell {
  #engine;
  #container;
  #fetch;
  #openEditor;
  #cwd;

  /** @param openEditor エディターを別タブで開く関数 (container, { folder, file }) */
  constructor({ engine, container, openEditor, fetch = (...args) => globalThis.fetch(...args) }) {
    this.#engine = engine;
    this.#container = container;
    this.#cwd = container.workdir ?? '/';
    this.#openEditor = openEditor;
    this.#fetch = fetch;
  }

  get prompt() { return `${this.#container.name}:${this.#cwd}$`; }

  /** @returns {Promise<{ ok: boolean, output: string, exit?: boolean }>} */
  async run(line) {
    if (line.trim() === 'exit') return { ok: true, output: '', exit: true };
    try {
      return { ok: true, output: await this.evaluate(line) };
    } catch (error) {
      return { ok: false, output: error.message };
    }
  }

  /** 1行を解釈して実行する。使える記号は && と、各コマンドの最後の「> パス」「>> パス」だけ。 */
  async evaluate(line) {
    const commands = [[]];
    for (const token of tokenize(line, this.#container.env ?? {})) {
      if (token.op === '&&') commands.push([]);
      else commands.at(-1).push(token);
    }
    if (commands.length === 1 && !commands[0].length) return '';
    if (commands.some((tokens) => !tokens.length)) throw new ContainerError('ESYNTAX', '&& の前後にコマンドを書いてください');
    let output = '';
    for (const tokens of commands) {
      if (output && !output.endsWith('\n')) output += '\n';
      output += await this.#evaluateOne(tokens);
    }
    return output;
  }

  async #evaluateOne(tokens) {
    const at = tokens.findIndex((token) => typeof token !== 'string');
    if (at === -1) return this.execute(tokens[0], tokens.slice(1));
    const { op } = tokens[at];
    const [target, extra] = tokens.slice(at + 1);
    if (!['>', '>>'].includes(op) || at === 0 || typeof target !== 'string' || extra !== undefined) {
      throw new ContainerError('ESYNTAX', '使える記号は && と、最後の「> パス」「>> パス」だけです');
    }
    const output = await this.execute(tokens[0], tokens.slice(1, at));
    await this.#fs(op === '>' ? 'writeFile' : 'appendFile', this.#resolve(target), output);
    return '';
  }

  #fs(method, ...args) { return this.#engine.fs(this.#container.id, method, ...args); }

  #resolve(path) { return normalizePath(path.startsWith('/') ? path : `${this.#cwd}/${path}`); }

  async execute(command, args) {
    switch (command) {
      case 'help':
        return HELP;
      case 'pwd':
        return `${this.#cwd}\n`;
      case 'cd': {
        const target = this.#resolve(args[0] ?? '/');
        if ((await this.#fs('stat', target)).type !== 'dir') {
          throw new ContainerError('ENOTDIR', `ディレクトリではありません: ${target}`);
        }
        this.#cwd = target;
        return '';
      }
      case 'ls':
        return this.#ls(args);
      case 'cat': {
        const { rest } = parseOptions(args);
        if (!rest.length) throw usage('cat パス');
        let output = '';
        for (const path of rest) output += await this.#fs('readFile', this.#resolve(path), 'utf-8');
        return output;
      }
      case 'rm': {
        const { options, rest } = parseOptions(args, { flags: ['-r', '-f'] });
        if (!rest.length) throw usage('rm [-r] パス');
        for (const path of rest) {
          const target = this.#resolve(path);
          if (options['-f'] && !await this.#fs('exists', target)) continue;
          await this.#fs('rm', target, { recursive: Boolean(options['-r']) });
        }
        return '';
      }
      case 'mkdir': {
        const { options, rest } = parseOptions(args, { flags: ['-p'] });
        if (!rest.length) throw usage('mkdir [-p] パス');
        for (const path of rest) {
          await this.#fs('mkdir', this.#resolve(path), { recursive: Boolean(options['-p']) });
        }
        return '';
      }
      case 'edit': {
        if (args.length > 1) throw usage('edit [パス]');
        const target = this.#resolve(args[0] ?? '.');
        const isDir = (await this.#fs('stat', target)).type === 'dir';
        // ファイルだけを開くときも、一覧にはプロジェクト全体を出す
        const home = this.#container.workdir ?? '/';
        const isInside = home === '/' || target.startsWith(`${home}/`);
        this.#openEditor(this.#container, isDir ? { folder: target } : { folder: isInside ? home : '/', file: target });
        return '';
      }
      case 'echo':
        return `${args.join(' ')}\n`;
      case 'env':
        return Object.entries(this.#container.env ?? {}).map(([name, value]) => `${name}=${value}\n`).join('');
      case 'curl':
        await this.#fs('exists', '/'); // 停止中のコンテナからは送れないようにする
        return curl(args, { fetch: this.#fetch, from: this.#container.name });
      case 'npm':
        return npm(args, { engine: this.#engine, container: this.#container, cwd: this.#cwd });
      case 'python':
      case 'python3':
      case 'pip':
      case 'pip3': {
        const commands = await import('../python/pip.js');
        return commands[command.replace('3', '')](args, { engine: this.#engine, container: this.#container, cwd: this.#cwd });
      }
      case 'java':
      case 'javac': {
        const { java } = await import('../java/cli.js');
        return java(command, args, { engine: this.#engine, container: this.#container, cwd: this.#cwd });
      }
      default:
        if (command.endsWith('.wasm')) {
          const { wasm } = await import('../wasi/cli.js');
          return wasm(command, args, { engine: this.#engine, container: this.#container, cwd: this.#cwd });
        }
        throw new ContainerError('ENOCMD', HOST_COMMANDS.includes(command)
          ? `${command} はコンテナの外のコマンドです。「ブラウザ」のターミナルで実行してください`
          : `コンテナの中に ${command} はありません（help で一覧を見られます）`);
    }
  }

  async #ls(args) {
    const { options, rest: [path = '.'] } = parseOptions(args, { flags: ['-l', '-a'] });
    const target = this.#resolve(path);
    const isDir = (await this.#fs('stat', target)).type === 'dir';
    const names = isDir ? await this.#fs('readdir', target) : [path];
    if (!options['-l']) return names.join('\n');
    const lines = await Promise.all(names.map(async (name) => {
      const { type, size } = await this.#fs('stat', isDir ? normalizePath(`${target}/${name}`) : target);
      return `${type === 'dir' ? 'd' : '-'} ${String(size).padStart(8)}  ${name}`;
    }));
    return lines.join('\n');
  }
}
