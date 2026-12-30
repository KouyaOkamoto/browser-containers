import { ContainerError } from './core/errors.js';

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
  exec コンテナ コマンド         コンテナの中で実行する
      ls [パス]  cat パス  rm [-r] パス  mkdir [-p] パス  echo 文字
      sh -c "echo 文字 > パス"   ファイルに書く（>> で追記）
  curl [-i] [-X メソッド] [-d 本文] http://コンテナ:ポート/パス
  clear                          表示を消す

例:
  run --name api2 api
  exec api2 ls /app
  curl http://api2:3000/users`;

const usage = (text) => new ContainerError('EUSAGE', `使い方: ${text}`);

/**
 * 1行を単語に分ける。引用符の外の記号は { op } として区別する。
 * @returns {(string | { op: string })[]}
 */
export function tokenize(line) {
  const tokens = [];
  // 引用符がつながった a"b c"d のような形も1語として扱う
  const pattern = /\s+|(>>|&&|\|\||[>|<;&])|((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\><|;&])+)/gsy;
  while (pattern.lastIndex < line.length) {
    const match = pattern.exec(line);
    if (!match) throw new ContainerError('ESYNTAX', '引用符が閉じていません');
    const [, op, word] = match;
    if (op) tokens.push({ op });
    else if (word !== undefined) {
      tokens.push(word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)/gs, (_, double, single, escaped) => (
        double?.replace(/\\(["\\$`])/g, '$1') ?? single ?? escaped)));
    }
  }
  return tokens;
}

/**
 * 先頭に並んだオプションを取り出す。最初の普通の単語から後ろには触れない
 * （run や exec では、そこから先がコンテナの中のコマンドになるため）。
 */
function parseOptions(args, { flags = [], values = [] } = {}) {
  const options = {};
  let i = 0;
  for (; i < args.length && /^-./.test(args[i]); i++) {
    const [name, inline] = args[i].startsWith('--') ? args[i].split(/=(.*)/s) : [args[i]];
    if (values.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) throw new ContainerError('EUSAGE', `${name} の値がありません`);
      options[name] = value;
    } else if (flags.includes(name)) {
      options[name] = true;
    } else if (/^-[a-z]{2,}$/i.test(name) && [...name.slice(1)].every((c) => flags.includes(`-${c}`))) {
      for (const c of name.slice(1)) options[`-${c}`] = true; // -rf のようなまとめ書き
    } else {
      throw new ContainerError('EUSAGE', `対応していないオプションです: ${name}`);
    }
  }
  return { options, rest: args.slice(i) };
}

const table = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('   ').trimEnd()).join('\n');
};

const absolute = (path) => (path.startsWith('/') ? path : `/${path}`);

/** docker風のコマンドを解釈する。画面には依存せず、結果を文字列で返す。 */
export class Shell {
  #engine;
  #start;
  #fetch;

  /**
   * @param start 指定したIDのコンテナを起動する関数。どこで動かすかは呼び出し側が決める
   */
  constructor({ engine, start, fetch = (...args) => globalThis.fetch(...args) }) {
    this.#engine = engine;
    this.#start = start;
    this.#fetch = fetch;
  }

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
      curl: () => this.#curl(args),
    };
    if (Object.hasOwn(commands, name)) return commands[name]();
    if (Object.hasOwn(UNSUPPORTED, name)) throw new ContainerError('ENOSYS', UNSUPPORTED[name]);
    if (['ls', 'cat', 'mkdir', 'echo', 'sh'].includes(name)) {
      throw new ContainerError('ENOCMD', `${name} はコンテナの中で実行します。例: exec api ${name} ...`);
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
    if (/^-(i|t|it|ti)$/.test(args[0])) {
      throw new ContainerError('ENOSYS', '対話モードはありません。exec コンテナ コマンド の形で1つずつ実行してください');
    }
    const [key, command, ...rest] = args;
    if (!command) throw usage('exec コンテナ コマンド');
    const { id } = await this.#find(key);
    const fs = (method, ...fsArgs) => this.#engine.fs(id, method, ...fsArgs);
    if (command !== 'sh') return this.#inside(fs, command, rest);

    if (rest[0] !== '-c' || rest.length !== 2) throw usage('exec コンテナ sh -c "コマンド"');
    const tokens = tokenize(rest[1]);
    const at = tokens.findIndex((token) => typeof token !== 'string');
    if (at === -1) return tokens.length ? this.#inside(fs, tokens[0], tokens.slice(1)) : '';
    const { op } = tokens[at];
    const [target, extra] = tokens.slice(at + 1);
    if (!['>', '>>'].includes(op) || at === 0 || typeof target !== 'string' || extra !== undefined) {
      throw new ContainerError('ESYNTAX', 'sh で使える記号は、最後の「> パス」か「>> パス」だけです');
    }
    const output = await this.#inside(fs, tokens[0], tokens.slice(1, at));
    await fs(op === '>' ? 'writeFile' : 'appendFile', absolute(target), output);
    return '';
  }

  /** コンテナの中で使える、小さなコマンド。 */
  async #inside(fs, command, args) {
    switch (command) {
      case 'ls': {
        const { rest: [path = '/'] } = parseOptions(args);
        const target = absolute(path);
        return (await fs('stat', target)).type === 'dir' ? (await fs('readdir', target)).join('\n') : path;
      }
      case 'cat': {
        const { rest } = parseOptions(args);
        if (!rest.length) throw usage('cat パス');
        let output = '';
        for (const path of rest) output += await fs('readFile', absolute(path), 'utf-8');
        return output;
      }
      case 'rm': {
        const { options, rest } = parseOptions(args, { flags: ['-r', '-f'] });
        if (!rest.length) throw usage('rm [-r] パス');
        for (const path of rest) {
          if (options['-f'] && !await fs('exists', absolute(path))) continue;
          await fs('rm', absolute(path), { recursive: Boolean(options['-r']) });
        }
        return '';
      }
      case 'mkdir': {
        const { options, rest } = parseOptions(args, { flags: ['-p'] });
        if (!rest.length) throw usage('mkdir [-p] パス');
        for (const path of rest) await fs('mkdir', absolute(path), { recursive: Boolean(options['-p']) });
        return '';
      }
      case 'echo':
        return `${args.join(' ')}\n`;
      default:
        throw new ContainerError('ENOCMD', `コンテナの中に ${command} はありません。使えるのは ls, cat, rm, mkdir, echo, sh です`);
    }
  }

  async #curl(args) {
    // curl はURLの後ろにもオプションを書けるので、すべて前に集めてから読む
    const options = {};
    const urls = [];
    for (let rest = args; rest.length;) {
      const parsed = parseOptions(rest, { flags: ['-i', '-s'], values: ['-X', '-d'] });
      Object.assign(options, parsed.options);
      if (parsed.rest.length) urls.push(parsed.rest[0]);
      rest = parsed.rest.slice(1);
    }
    if (urls.length !== 1) throw usage('curl [-i] [-X メソッド] [-d 本文] http://コンテナ:ポート/パス');
    const method = (options['-X'] ?? (options['-d'] === undefined ? 'GET' : 'POST')).toUpperCase();
    const response = await this.#fetch(containerUrl(urls[0]), { method, body: options['-d'] });
    const text = await response.text();
    return options['-i'] ? `HTTP ${response.status}\n${text}` : text;
  }
}

/** http://api:3000/users → /@api/3000/users */
function containerUrl(input) {
  if (input.startsWith('/@')) return input;
  const match = /^(?:http:\/\/)?([a-z0-9][a-z0-9_.-]*)(?::(\d+))?(\/.*)?$/.exec(input);
  if (!match) throw new ContainerError('EINVAL', `呼べるのは http://コンテナ:ポート/ の形だけです: ${input}`);
  const [, name, port = '80', path = '/'] = match;
  if (name === 'localhost') {
    throw new ContainerError('EINVAL', 'localhost ではなく、コンテナの名前で呼んでください。例: http://api:3000/');
  }
  return `/@${name}/${port}${path}`;
}
