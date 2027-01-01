import { ContainerError } from '../core/errors.js';
import { normalizePath } from '../core/overlay-fs.js';
import { parseMixedOptions, usage } from '../shell/parse.js';
import { PACKAGES_FILE, WHEELS, readRuntime } from './runtime.js';

// ブラウザの機能を使うので、必要になるまで読み込まない
const runPythonJob = async (...args) => (await import('./job.js')).runPythonJob(...args);

const USAGE = 'pip install パッケージ、pip install -r requirements.txt、pip uninstall パッケージ、pip list';
const keyOf = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
const nameOf = (requirement) => keyOf(/^[A-Za-z0-9][\w.-]*/.exec(requirement)?.[0] ?? '');

/**
 * 1つの指定を整える。[standard] の中身は、ブラウザで動かない高速化用の部品なので外す。
 * @param text 'fastapi[standard]>=0.100'
 */
export function parseRequirement(text) {
  const requirement = text.trim();
  if (!nameOf(requirement) || /:\/\//.test(requirement)) throw new ContainerError('EINVAL', `この書き方には対応していません: ${requirement}`);
  return requirement.replace(/^(fastapi|uvicorn)\[[^\]]*\]/i, '$1');
}

/** requirements.txt を読む。 */
export function parseRequirements(source) {
  return source.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean).map((line) => {
    if (line.startsWith('-')) throw new ContainerError('ENOSYS', `requirements.txt のこの書き方には対応していません: ${line}`);
    return parseRequirement(line);
  });
}

/** 失敗の説明に、次に何をすればよいかを添える。 */
function explain(message) {
  const name = /Can't find a pure Python 3 wheel for '?([^'\s]+)'?/.exec(message)?.[1];
  if (name) return `${name} は、ブラウザ用のものが配られていないため使えません（C言語などで書かれた部品を含んでいます）`;
  const missing = /Can't fetch metadata for '([^']+)'/.exec(message)?.[1];
  if (missing) return `パッケージが見つからないか、pypi.org に接続できません: ${missing}`;
  return message.split('\n').at(-1);
}

async function readState(fs) {
  return await fs('exists', PACKAGES_FILE)
    ? JSON.parse(await fs('readFile', PACKAGES_FILE, 'utf-8')) : { requirements: [], lock: { packages: {} } };
}

/**
 * ちょうど requirements の分が入った状態にする。
 * @param fs (method, ...args) => Promise
 * @param pinned 前に入れた版のまま保つ名前
 * @param onStart 実際に取得を始めるときに呼ばれる
 * @returns 新しく入ったもの ['fastapi 0.136.1']。何も変わらなければ undefined
 */
export async function installRequirements(fs, requirements, { pinned = new Set(), onStart = () => {} } = {}) {
  const before = await readState(fs);
  if (JSON.stringify(before.requirements) === JSON.stringify(requirements)) return undefined;
  const { pyodide: version } = await readRuntime({ exists: (path) => fs('exists', path), readFile: (...args) => fs('readFile', ...args) })
    ?? {};
  if (!version) throw new ContainerError('ENOPYTHON', 'Pythonのイメージではありません。python から作ったコンテナで使ってください');
  onStart();
  const wanted = requirements.map((text) => (
    pinned.has(nameOf(text)) ? `${nameOf(text)}==${before.lock.packages[nameOf(text)].version}` : text));
  const { lock, files } = requirements.length
    ? await runPythonJob('install', { version, requirements: wanted }).catch((error) => {
      throw new ContainerError('EPIP', explain(error.detail ?? error.message));
    })
    : { lock: undefined, files: {} };

  const stale = Object.values(before.lock.packages).map((entry) => entry.file_name).filter((file) => !Object.hasOwn(files, file));
  await fs('mkdir', WHEELS, { recursive: true });
  for (const [file, body] of Object.entries(files)) {
    if (!await fs('exists', `${WHEELS}/${file}`)) await fs('writeFile', `${WHEELS}/${file}`, body);
  }
  if (lock) await fs('writeFile', PACKAGES_FILE, JSON.stringify({ requirements, lock }));
  else if (await fs('exists', PACKAGES_FILE)) await fs('rm', PACKAGES_FILE);
  for (const file of stale) await fs('rm', `${WHEELS}/${file}`);
  return Object.entries(lock?.packages ?? {})
    .filter(([name, { version: now }]) => before.lock.packages[name]?.version !== now)
    .map(([, entry]) => `${entry.name} ${entry.version}`).sort();
}

/** コンテナの中の pip コマンド。 */
export async function pip([command, ...args], { engine, container, cwd }) {
  const fs = (method, ...rest) => engine.fs(container.id, method, ...rest);
  const { options, rest } = parseMixedOptions(args, {
    flags: ['--no-cache-dir', '-U', '--upgrade', '-q', '--quiet', '-y', '--yes', '--break-system-packages', '--user'],
    values: ['-r', '--requirement'],
  });
  const before = await readState(fs);
  let next;
  let pinned = new Set();
  switch (command) {
    case 'install': {
      const file = options['-r'] ?? options['--requirement'];
      const added = [
        ...file ? parseRequirements(await fs('readFile', normalizePath(file.startsWith('/') ? file : `${cwd}/${file}`), 'utf-8')) : [],
        ...rest.map(parseRequirement),
      ];
      if (!added.length && !file) throw usage(USAGE);
      const names = new Set(added.map(nameOf));
      const kept = before.requirements.filter((text) => !names.has(nameOf(text)));
      next = [...kept, ...added];
      pinned = new Set(kept.map(nameOf));
      break;
    }
    case 'uninstall': {
      if (!rest.length) throw usage('pip uninstall パッケージ');
      const names = new Set(rest.map(keyOf));
      for (const name of names) {
        if (!before.requirements.some((text) => nameOf(text) === name)) throw new ContainerError('ENOENT', `pip install で入れたものではありません: ${name}`);
      }
      next = before.requirements.filter((text) => !names.has(nameOf(text)));
      pinned = new Set(next.map(nameOf));
      break;
    }
    case 'list':
    case 'freeze':
      return Object.values(before.lock.packages).map(({ name, version }) => (command === 'list' ? `${name} ${version}` : `${name}==${version}`))
        .sort().join('\n') || '（まだ何も入っていません）';
    default:
      throw usage(USAGE);
  }
  const added = await installRequirements(fs, next, { pinned });
  if (!added) return '変更はありません';
  await engine.restartServers(container.id);
  const lines = [added.length ? `入れました: ${added.join('、')}` : '取り除きました'];
  if (container.image?.startsWith('folder/')) lines.push('手元の requirements.txt には書き込みません。残すには、自分で書き足してください');
  return lines.join('\n');
}

/** コンテナの中の python コマンド。 */
export async function python(args, { engine, container, cwd }) {
  const fs = (method, ...rest) => engine.fs(container.id, method, ...rest);
  const runtime = await readRuntime({ exists: (path) => fs('exists', path), readFile: (...rest) => fs('readFile', ...rest) });
  if (!runtime) throw new ContainerError('ENOPYTHON', 'このコンテナには python がありません。run python か、Dockerfile の FROM python で使えます');
  if (['-V', '--version'].includes(args[0])) return `Python ${runtime.python}（Pyodide ${runtime.pyodide}）`;
  if (!args.length) throw new ContainerError('ENOSYS', '対話モードには対応していません。python ファイル名 か python -c "コード" の形で使ってください');
  if (args[0] === '-m' && args[1] === 'pip') return pip(args.slice(2), { engine, container, cwd });
  if (args[0].startsWith('-') && (!['-c', '-m'].includes(args[0]) || args.length < 2)) throw usage('python ファイル名、python -c "コード"、python -m モジュール');
  if (!args[0].startsWith('-')) await fs('stat', normalizePath(args[0].startsWith('/') ? args[0] : `${cwd}/${args[0]}`));
  const { output, code } = await runPythonJob('run', {
    version: runtime.pyodide, container: container.name, fs, env: container.env ?? {}, directory: cwd, args,
  });
  if (code) throw new ContainerError('EEXIT', `${output}（終了コード ${code}）`);
  return output;
}
