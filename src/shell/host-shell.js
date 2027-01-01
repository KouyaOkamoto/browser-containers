import { normalizeRef } from '../core/container-options.js';
import { ContainerError } from '../core/errors.js';
import { pickName } from '../core/names.js';
import { ContainerShell } from './container-shell.js';
import { curl } from './curl.js';
import { parseMixedOptions, parseOptions, tokenize, usage } from './parse.js';

/** 本物のDockerにはあるが、ここにはないもの。理由を伝える。 */
const UNSUPPORTED = {
  push: 'イメージの配布元（レジストリ）はありません。save でファイルにすると、人に渡せます',
  'compose build': 'build は要りません。compose up が、変わった所だけを作り直します',
  network: 'ネットワークを作らなくても、すべてのコンテナが名前で通信できます',
};

const HELP = `使えるコマンド（先頭に docker を付けても動きます）
  open                           手元のフォルダーを選んで、コンテナにする
  open コンテナ                  フォルダーの監視を再開する
  compose up / down [-v] / ps / logs / stop / restart / ls / forget
                                 compose.yaml に書いた複数のコンテナをまとめて動かす
  edit コンテナ [パス]           中のファイルを、別タブのエディターで開く
  ps [-a]                        実行中のコンテナ（-a で停止中も）
  images                         イメージの一覧
  build -t 名前 [--no-cache]     フォルダーの Dockerfile からイメージを作る
  history イメージ               イメージのレイヤーが、どの行でできたか
  tag イメージ 新しい名前 / rmi イメージ
  pull イメージ                  言語の実行環境を先に取得する（python、java。run のときでもよい）
  save [-o ファイル名] イメージ  イメージを1つのファイルにする
  load                           save で作ったファイルを選んで、読み込む
  run [オプション] イメージ      コンテナを作って起動する
      --name 名前                名前を付ける
      -e 名前=値                 環境変数を渡す（いくつでも）
      -v ボリューム:/パス[:ro]   ボリュームを置く（:ro は読み取り専用）
  stop / start / restart コンテナ
  logs コンテナ                  サーバーの記録（このページを開いてからの分）
  rm [-f] コンテナ               削除する（-f で実行中でも）
  inspect コンテナ               設定を調べる
  diff コンテナ                  イメージから変わったファイル（A:追加 C:変更 D:削除）
  volume ls / create / rm / inspect 名前
                                 コンテナを消しても残る、データの置き場所
  commit コンテナ 新イメージ     書き込み層をレイヤーとして固める
  exec コンテナ コマンド         コンテナの中で1つだけ実行する
  exec -it コンテナ sh           中に入る（図のコンテナを押しても同じ）
  curl [-i] [-X メソッド] [-H "名前: 値"] [-d 本文] http://コンテナ:ポート/パス
  clear                          表示を消す

例:
  run --name api2 api
  exec api2 ls /app
  curl http://api2:3000/users`;

const table = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('   ').trimEnd()).join('\n');
};

const formatSize = (bytes) => (bytes < 1000 ? `${bytes}B` : bytes < 1e6 ? `${(bytes / 1000).toFixed(1)}kB` : `${(bytes / 1e6).toFixed(1)}MB`);

/** ブラウザ側のターミナル。docker風のコマンドを解釈する。画面には依存せず、結果を文字列で返す。 */
export class HostShell {
  #engine;
  #start;
  #attach;
  #openFolder;
  #compose;
  #builds;
  #files;
  #logs;
  #openEditor;
  #fetch;

  /**
   * @param start 指定したIDのコンテナを起動する関数。どこで動かすかは呼び出し側が決める
   * @param attach コンテナの中のターミナルを開く関数
   * @param openFolder フォルダーを開く関数。コンテナを渡すと、その監視を再開する
   * @param compose 複数のコンテナをまとめて動かす Compose
   * @param builds フォルダーからイメージを作る Builds
   * @param files 手元のファイルの読み書き { download(name, bytes), pick() }
   * @param logs コンテナ名から、サーバーの記録を文字列で返す関数
   * @param openEditor エディターを別タブで開く関数 (container, { folder, file })
   */
  constructor({ engine, start, attach, openFolder, compose, builds, files, logs, openEditor, fetch = (...args) => globalThis.fetch(...args) }) {
    this.#engine = engine;
    this.#start = start;
    this.#attach = attach;
    this.#openFolder = openFolder;
    this.#compose = compose;
    this.#builds = builds;
    this.#files = files;
    this.#logs = logs;
    this.#openEditor = openEditor;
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
    if (tokens[0] === 'docker-compose') tokens[0] = 'compose';
    if (!tokens.length) return '';
    const op = tokens.find((token) => typeof token !== 'string')?.op;
    if (op) {
      if (tokens[0] === 'save') throw new ContainerError('ESYNTAX', `${op} は使えません。save -o ファイル名 イメージ と打ってください`);
      if (tokens[0] === 'load') throw new ContainerError('ESYNTAX', `${op} は使えません。load とだけ打つと、ファイルを選べます`);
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
      build: () => this.#build(args),
      history: () => this.#history(args),
      diff: async () => {
        if (args.length !== 1) throw usage('diff コンテナ');
        const changes = await this.#engine.diff((await this.#find(args[0])).id);
        return changes.map(({ kind, path }) => `${kind} ${path}`).join('\n') || '（イメージから変わっていません）';
      },
      tag: async () => {
        if (args.length !== 2) throw usage('tag イメージ 新しい名前');
        await this.#engine.tag(...args);
        return args[1];
      },
      rmi: async () => {
        if (!args.length) throw usage('rmi イメージ');
        const lines = [];
        for (const name of args) {
          const count = await this.#engine.removeImage(name);
          await this.#builds.forget(normalizeRef(name));
          lines.push(`${name}${count ? `（使われなくなったレイヤー${count}枚も消しました）` : ''}`);
        }
        return lines.join('\n');
      },
      pull: async () => {
        if (args.length !== 1) throw usage('pull イメージ');
        const { name, isPulled } = await this.#engine.pull(args[0]);
        if (!name) return `${args[0]} は、そのまま使えます`;
        return isPulled ? `${name} の実行環境を取得しました` : `${name} の実行環境は、すでにあります`;
      },
      save: () => this.#save(args),
      load: () => this.#load(args),
      run: () => this.#run(args),
      start: () => this.#each(args, 'start コンテナ', (c) => (c.running ? undefined : this.#start(c.id))),
      stop: () => this.#each(args, 'stop コンテナ', (c) => this.#engine.stop(c.id)),
      restart: () => this.#each(args, 'restart コンテナ', (c) => this.#restart(c)),
      open: async () => {
        if (args.length > 1) throw usage('open [コンテナ]');
        return this.#openFolder(args.length ? await this.#find(args[0]) : undefined);
      },
      compose: () => this.#composeCommand(args),
      edit: async () => {
        if (!args.length || args.length > 2) throw usage('edit コンテナ [パス]');
        return this.#shellIn(await this.#find(args[0])).execute('edit', args.slice(1));
      },
      logs: async () => {
        if (args.length !== 1) throw usage('logs コンテナ');
        return this.#logs((await this.#find(args[0])).name) || '（まだ記録がありません）';
      },
      rm: () => this.#rm(args),
      inspect: () => this.#inspect(args),
      volume: () => this.#volume(args),
      commit: () => this.#commit(args),
      exec: () => this.#exec(args),
      curl: () => curl(args, { fetch: this.#fetch }),
    };
    if (Object.hasOwn(commands, name)) return commands[name]();
    if (Object.hasOwn(UNSUPPORTED, name)) throw new ContainerError('ENOSYS', UNSUPPORTED[name]);
    if (['ls', 'cat', 'cd', 'pwd', 'mkdir', 'echo', 'sh', 'npm', 'python', 'python3', 'pip', 'java', 'javac'].includes(name)) {
      throw new ContainerError('ENOCMD', `${name} はコンテナの中で実行します。図のコンテナを押すと、中に入れます`);
    }
    throw new ContainerError('ENOCMD', `コマンドがありません: ${name}（help で一覧を見られます）`);
  }

  #shellIn(container) {
    return new ContainerShell({ engine: this.#engine, container, openEditor: this.#openEditor, fetch: this.#fetch });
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

  async #build(args) {
    const { options, rest: places } = parseMixedOptions(args, { flags: ['--no-cache'], values: ['-t', '--tag'] });
    const name = options['-t'] ?? options['--tag'];
    if (!name) throw usage('build -t イメージ名 [--no-cache]');
    if (places.some((place) => place !== '.')) {
      throw new ContainerError('EUSAGE', 'フォルダーは、この後に出る画面で選びます。build -t 名前 とだけ打ってください');
    }
    return this.#builds.build(normalizeRef(name), { noCache: Boolean(options['--no-cache']) });
  }

  async #save(args) {
    const { options, rest: names } = parseMixedOptions(args, { values: ['-o', '--output'] });
    if (!names.length) throw usage('save [-o ファイル名] イメージ');
    const file = (options['-o'] ?? options['--output'] ?? `${normalizeRef(names[0]).replace(/[/:]/g, '-')}.tar`).replace(/^\.\//, '');
    if (!file || /[/\\]/.test(file)) throw new ContainerError('EINVAL', `保存先はダウンロードのフォルダーです。ファイルの名前だけを書いてください: ${file}`);
    const images = new Set((await this.#engine.images()).map(({ ref }) => ref));
    const containers = new Set((await this.#engine.ps()).map((c) => c.name));
    const container = names.find((name) => !images.has(normalizeRef(name)) && containers.has(name));
    if (container) {
      throw new ContainerError('ENOIMAGE', `${container} はコンテナです。先に commit ${container} 新しい名前 でイメージにしてください`);
    }
    const bytes = await this.#engine.saveImages(names);
    this.#files.download(file, bytes);
    return `${file}（${formatSize(bytes.length)}）をダウンロードします。受け取った人は load で読み込めます`;
  }

  async #load(args) {
    if (args.length) throw new ContainerError('EUSAGE', 'ファイルは、この後に出る画面で選びます。load とだけ打ってください');
    const file = await this.#files.pick();
    if (!file) return 'キャンセルしました';
    const results = await this.#engine.loadImages(new Uint8Array(await file.arrayBuffer()));
    const lines = results.map(({ ref, layers, added, status }) => (status === 'same'
      ? `${ref} は、同じものがすでにあります`
      : `${ref} を読み込みました（レイヤー${layers}枚、うち新しいもの${added}枚${status === 'replaced' ? '。前の同じ名前のイメージと置き換えました' : ''}）`));
    if (results.some(({ status }) => status !== 'same')) {
      lines.push('コンテナの間に隔離はありません。信頼できる人から受け取ったものだけを run してください');
    }
    return lines.join('\n');
  }

  /** 本物と同じく、新しいものを上に出す。 */
  async #history(args) {
    if (args.length !== 1) throw usage('history イメージ');
    const { history = [] } = await this.#engine.getImage(args[0]);
    return table([['LAYER', 'SIZE', 'CREATED BY'], ...history.toReversed().map(({ layer, size, instruction }) => [
      layer?.slice(0, 12) ?? '-', formatSize(size), instruction])]);
  }

  async #run(args) {
    if (args.some((a) => /^(-p|--publish)/.test(a))) {
      throw new ContainerError('EUSAGE', '-p は要りません。どのポートも http://コンテナ:ポート/ で呼べます');
    }
    if (args.some((a) => /^--mount/.test(a))) {
      throw new ContainerError('EUSAGE', '--mount の代わりに -v ボリューム:/パス を使ってください');
    }
    const { options, rest: [image, ...command] } = parseOptions(args, {
      flags: ['-d', '--detach'], values: ['--name'], lists: ['-e', '--env', '-v', '--volume'],
    });
    if (!image) throw usage('run [--name 名前] [-e 名前=値] [-v ボリューム:/パス] イメージ');
    if (command.length) {
      throw new ContainerError('EUSAGE', '起動するサーバーはイメージで決まっています（Dockerfile の CMD）。--name などのオプションは、イメージより前に付けてください');
    }
    const name = options['--name'] ?? pickName(image, (await this.#engine.ps()).map((c) => c.name));
    const container = await this.#engine.create({
      name,
      image,
      env: Object.fromEntries([...options['-e'] ?? [], ...options['--env'] ?? []].map((text) => text.split(/=(.*)/s).slice(0, 2))),
      volumes: [...options['-v'] ?? [], ...options['--volume'] ?? []],
    });
    await this.#start(container.id);
    return `${container.id}（${name}）`;
  }

  async #rm(args) {
    const { options, rest } = parseOptions(args, { flags: ['-f', '--force'] });
    return this.#each(rest, 'rm [-f] コンテナ', async (c) => {
      if (options['-f'] || options['--force']) await this.#engine.stop(c.id);
      await this.#engine.rm(c.id);
    });
  }

  async #inspect(args) {
    if (args.length !== 1) throw usage('inspect コンテナ');
    const c = await this.#find(args[0]);
    return JSON.stringify({
      Id: c.id,
      Name: c.name,
      Image: c.image,
      Running: c.running,
      Env: c.env ?? {},
      Mounts: (c.mounts ?? []).map(({ volume, path, readonly }) => ({ Volume: volume, Path: path, ReadOnly: readonly })),
      Ports: c.servers,
      Layers: c.layers?.map((id) => id.slice(0, 12)),
    }, null, 2);
  }

  /** サービス名を省くと、プロジェクトのすべてのコンテナが対象になる。 */
  async #composeCommand(args) {
    const { options: { '-p': name }, rest: [action, ...rest] } = parseOptions(args, { values: ['-p'] });
    const help = 'compose [-p プロジェクト] up / down [-v] / ps / logs / stop / start / restart [サービス] / ls / forget';
    const select = async (services) => {
      const project = await this.#compose.find(name, { isActive: true });
      const unknown = services.find((service) => !project.containers.some((c) => c.compose.service === service));
      if (unknown !== undefined) throw new ContainerError('ENOSERVICE', `サービスのコンテナがありません: ${unknown}（compose ps で一覧を見られます）`);
      return project.containers.filter((c) => !services.length || services.includes(c.compose.service));
    };
    const each = async (act) => {
      const { rest: services } = parseOptions(rest);
      const containers = await select(services);
      for (const container of containers) await act(container);
      return containers.map((c) => c.name).join('\n');
    };
    switch (action) {
      case 'up': {
        const { rest: services } = parseOptions(rest, { flags: ['-d', '--detach', '--build'] });
        if (services.length) throw new ContainerError('EUSAGE', 'compose up は、すべてのサービスをまとめて起動します。サービス名は付けられません');
        // まだ1つもなければ、フォルダーを選ぶところから始める
        if (name === undefined && await this.#compose.isEmpty()) return this.#openFolder();
        return this.#compose.up((await this.#compose.find(name)).name);
      }
      case 'down': {
        const { options, rest: extra } = parseOptions(rest, { flags: ['-v', '--volumes'] });
        if (extra.length) throw usage(help);
        const removed = await this.#compose.down(await this.#compose.find(name, { isActive: true }), {
          withVolumes: Boolean(options['-v'] ?? options['--volumes']),
        });
        return removed.length ? `${removed.join('\n')}\nを削除しました` : '削除するものはありません';
      }
      case 'ps':
        return table([['SERVICE', 'NAME', 'STATUS', 'PORTS'], ...(await select([])).map((c) => [
          c.compose.service, c.name, c.running ? 'Up' : 'Exited', Object.keys(c.servers).join(', ')])]);
      case 'logs': {
        const { rest: services } = parseOptions(rest);
        const lines = (await select(services)).flatMap((c) => (
          (this.#logs(c.name) || '（まだ記録がありません）').split('\n').map((line) => [c.compose.service, `| ${line}`])));
        return lines.length ? table(lines) : 'コンテナがありません';
      }
      case 'stop': return each((c) => this.#engine.stop(c.id));
      case 'start': return each((c) => (c.running ? undefined : this.#start(c.id)));
      case 'restart': return each((c) => this.#restart(c));
      case 'ls':
        return table([['NAME', 'STATUS'], ...(await this.#compose.list()).map(({ name: project, containers }) => [
          project, containers.length ? `${containers.filter((c) => c.running).length}/${containers.length} Up` : '-'])]);
      case 'forget': {
        if (name === undefined) throw usage('compose -p プロジェクト forget');
        await this.#compose.forget(await this.#compose.find(name));
        return `${name} を一覧から外しました`;
      }
      default:
        if (Object.hasOwn(UNSUPPORTED, `compose ${action}`)) throw new ContainerError('ENOSYS', UNSUPPORTED[`compose ${action}`]);
        throw usage(help);
    }
  }

  async #restart(container) {
    await this.#engine.stop(container.id);
    await this.#start(container.id);
  }

  async #volume([action, ...names]) {
    if (action === 'ls' && !names.length) {
      const volumes = await this.#engine.volumes();
      return table([['VOLUME NAME', 'USED BY'], ...volumes.map((v) => [v.name, v.usedBy.join(', ') || '-'])]);
    }
    if (action === 'create' && names.length === 1) {
      await this.#engine.createVolume(names[0]);
      return names[0];
    }
    if (action === 'inspect' && names.length === 1) {
      const { name, created, usedBy, files } = await this.#engine.inspectVolume(names[0]);
      return JSON.stringify({
        Name: name,
        CreatedAt: new Date(created).toISOString(),
        UsedBy: usedBy,
        Files: Object.fromEntries(files.map(({ path, size }) => [path, size])),
      }, null, 2);
    }
    if (action === 'rm' && names.length) {
      for (const name of names) await this.#engine.removeVolume(name);
      return names.join('\n');
    }
    throw usage('volume ls、volume create 名前、volume inspect 名前、volume rm 名前');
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
    const shell = this.#shellIn(container);
    if (command !== 'sh') return shell.execute(command, rest);
    if (rest[0] !== '-c' || rest.length !== 2) throw usage('exec コンテナ sh -c "コマンド"');
    return shell.evaluate(rest[1]);
  }
}
