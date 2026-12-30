import { ContainerError } from '../core/errors.js';
import { ContainerShell } from './container-shell.js';
import { curl } from './curl.js';
import { parseOptions, tokenize, usage } from './parse.js';

/** 本物のDockerにはあるが、ここにはないもの。理由を伝える。 */
const UNSUPPORTED = {
  build: 'イメージの定義は images/index.js に書きます。動いているコンテナから作るなら commit を使ってください',
  pull: 'イメージの配布元（レジストリ）はありません。使えるイメージは images で見られます',
  push: 'イメージの配布元（レジストリ）はありません',
  logs: 'ログの保存はありません。manager.html を開いている間のイベントは、そこで見られます',
  rmi: 'イメージの削除にはまだ対応していません',
  network: 'ネットワークを作らなくても、すべてのコンテナが名前で通信できます',
  volume: 'ボリュームはありません。データはコンテナの書き込み層に残ります',
  compose: '複数のコンテナをまとめて起動する機能はありません',
};

const HELP = `使えるコマンド（先頭に docker を付けても動きます）
  ps [-a]                        実行中のコンテナ（-a で停止中も）
  images                         イメージの一覧
  run [--name 名前] イメージ     コンテナを作って起動する
  stop / start コンテナ          止める / もう一度動かす
  rm [-f] コンテナ               削除する（-f で実行中でも）
  commit コンテナ 新イメージ     書き込み層をレイヤーとして固める
  exec コンテナ コマンド         コンテナの中で1つだけ実行する
  exec -it コンテナ sh           中に入る（図のコンテナを押しても同じ）
  curl [-i] [-X メソッド] [-d 本文] http://コンテナ:ポート/パス
  clear                          表示を消す

例:
  run --name api2 api
  exec api2 ls /app
  curl http://api2:3000/users`;

const table = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('   ').trimEnd()).join('\n');
};

/** ブラウザ側のターミナル。docker風のコマンドを解釈する。画面には依存せず、結果を文字列で返す。 */
export class HostShell {
  #engine;
  #start;
  #attach;
  #fetch;

  /**
   * @param start 指定したIDのコンテナを起動する関数。どこで動かすかは呼び出し側が決める
   * @param attach コンテナの中のターミナルを開く関数
   */
  constructor({ engine, start, attach, fetch = (...args) => globalThis.fetch(...args) }) {
    this.#engine = engine;
    this.#start = start;
    this.#attach = attach;
    this.#fetch = fetch;
  }

  get prompt() { return '$'; }

  /** @returns {Promise<{ ok: boolean, output: string }>} */
  async run(line) {
    try {
      return { ok: true, output: await this.#dispatch(line) ?? '' };
    } catch (error) {
      return { ok: false, output: error.message };
    }
  }

  async #dispatch(line) {
    const tokens = tokenize(line);
    if (tokens[0] === 'docker') tokens.shift();
    if (!tokens.length) return '';
    const op = tokens.find((token) => typeof token !== 'string')?.op;
    if (op) {
      throw new ContainerError('ESYNTAX', tokens[0] === 'exec' && op.startsWith('>')
        ? `${op} は docker の外側で解釈されるので、コンテナの中には書けません。sh -c "echo 文字 ${op} パス" のように囲んでください`
        : `${op} には対応していません。URLなどの一部なら '...' で囲んでください`);
    }
    const [name, ...args] = tokens;
    const commands = {
      help: () => HELP,
      '--help': () => HELP,
      ps: () => this.#ps(args),
      images: () => this.#images(),
      run: () => this.#run(args),
      start: () => this.#each(args, 'start コンテナ', (c) => (c.running ? undefined : this.#start(c.id))),
      stop: () => this.#each(args, 'stop コンテナ', (c) => this.#engine.stop(c.id)),
      rm: () => this.#rm(args),
      commit: () => this.#commit(args),
      exec: () => this.#exec(args),
      curl: () => curl(args, { fetch: this.#fetch }),
    };
    if (Object.hasOwn(commands, name)) return commands[name]();
    if (Object.hasOwn(UNSUPPORTED, name)) throw new ContainerError('ENOSYS', UNSUPPORTED[name]);
    if (['ls', 'cat', 'cd', 'pwd', 'mkdir', 'echo', 'sh'].includes(name)) {
      throw new ContainerError('ENOCMD', `${name} はコンテナの中で実行します。図のコンテナを押すと、中に入れます`);
    }
    throw new ContainerError('ENOCMD', `コマンドがありません: ${name}（help で一覧を見られます）`);
  }

  /** 名前か、IDの先頭の一部で探す。 */
  async #find(key) {
    const containers = await this.#engine.ps();
    const named = containers.find((c) => c.name === key);
    if (named) return named;
    const matches = containers.filter((c) => c.id.startsWith(key));
    if (matches.length === 1) return matches[0];
    throw new ContainerError('ENOCONTAINER', matches.length
      ? `IDが複数のコンテナに当てはまります: ${key}`
      : `コンテナがありません: ${key}（ps -a で一覧を見られます）`);
  }

  async #each(keys, help, action) {
    if (!keys.length) throw usage(help);
    for (const key of keys) await action(await this.#find(key));
    return keys.join('\n');
  }

  async #ps(args) {
    const { options } = parseOptions(args, { flags: ['-a', '--all'] });
    const all = options['-a'] || options['--all'];
    const containers = (await this.#engine.ps()).filter((c) => all || c.running);
    return table([
      ['CONTAINER ID', 'IMAGE', 'STATUS', 'PORTS', 'NAMES'],
      ...containers.map((c) => [
        c.id, c.image, c.running ? 'Up' : 'Exited', Object.keys(c.servers).join(', '), c.name,
      ]),
    ]);
  }

  async #images() {
    return table([
      ['IMAGE', 'IMAGE ID', 'LAYERS'],
      ...(await this.#engine.images()).map((i) => [i.ref, i.id.slice(0, 12), String(i.layers.length)]),
    ]);
  }

  async #run(args) {
    if (args.some((a) => /^(-p|--publish)/.test(a))) {
      throw new ContainerError('EUSAGE', '-p は要りません。どのポートも http://コンテナ:ポート/ で呼べます');
    }
    const { options, rest: [image, ...command] } = parseOptions(args, {
      flags: ['-d', '--detach'], values: ['--name'],
    });
    if (!image) throw usage('run [--name 名前] イメージ');
    if (command.length) {
      throw new ContainerError('EUSAGE', '起動するサーバーはイメージで決まっています。名前は --name をイメージより前に付けてください');
    }
    const name = options['--name'] ?? await this.#unusedName(image);
    const container = await this.#engine.create({ name, image });
    await this.#start(container.id);
    return `${container.id}（${name}）`;
  }

  async #unusedName(image) {
    const used = new Set((await this.#engine.ps()).map((c) => c.name));
    const base = image.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').replace(/^[^a-z0-9]+/, '') || 'container';
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base}-${i}`;
    return name;
  }

  async #rm(args) {
    const { options, rest } = parseOptions(args, { flags: ['-f', '--force'] });
    return this.#each(rest, 'rm [-f] コンテナ', async (c) => {
      if (options['-f'] || options['--force']) await this.#engine.stop(c.id);
      await this.#engine.rm(c.id);
    });
  }

  async #commit(args) {
    if (args.length !== 2) throw usage('commit コンテナ 新しいイメージ名');
    const { id } = await this.#find(args[0]);
    const image = await this.#engine.commit(id, args[1]);
    return image.id.slice(0, 12);
  }

  async #exec(args) {
    const interactive = /^-(it|ti|i|t)$/.test(args[0]);
    const [key, command, ...rest] = interactive ? args.slice(1) : args;
    if (!key || (!command && !interactive)) throw usage('exec コンテナ コマンド');
    const container = await this.#find(key);
    if (interactive) {
      if (rest.length || !['sh', 'bash', undefined].includes(command)) {
        throw new ContainerError('EUSAGE', '-it で使えるのは sh だけです。例: exec -it api sh');
      }
      this.#attach(container);
      return '';
    }
    const shell = new ContainerShell({ engine: this.#engine, container, fetch: this.#fetch });
    if (command !== 'sh') return shell.execute(command, rest);
    if (rest[0] !== '-c' || rest.length !== 2) throw usage('exec コンテナ sh -c "コマンド"');
    return shell.evaluate(rest[1]);
  }
}
