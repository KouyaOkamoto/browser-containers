import { ContainerError } from '../core/errors.js';
import { parseMixedOptions, usage } from './parse.js';

/** @param from コンテナの中から送るときの、そのコンテナの名前 */
export async function curl(args, { fetch, from }) {
  // curl はURLの後ろにもオプションを書けるので、すべて前に集めてから読む
  const { options, rest: urls } = parseMixedOptions(args, { flags: ['-i', '-s'], values: ['-X', '-d'], lists: ['-H'] });
  if (urls.length !== 1) throw usage('curl [-i] [-X メソッド] [-H "名前: 値"] [-d 本文] http://コンテナ:ポート/パス');
  const method = (options['-X'] ?? (options['-d'] === undefined ? 'GET' : 'POST')).toUpperCase();
  const headers = Object.fromEntries((options['-H'] ?? []).map((line) => {
    const [, name, value] = /^([\w-]+):\s*(.*)$/.exec(line) ?? [];
    if (!name) throw new ContainerError('EINVAL', `-H は "名前: 値" の形で書いてください: ${line}`);
    return [name, value];
  }));
  if (from) headers['x-container-from'] = from;
  const response = await fetch(containerUrl(urls[0], from), {
    method, body: options['-d'], headers,
  });
  const text = await response.text();
  return options['-i'] ? `HTTP ${response.status}\n${text}` : text;
}

/** http://api:3000/users → /@api/3000/users */
function containerUrl(input, from) {
  if (input.startsWith('/@')) return input;
  const match = /^(?:http:\/\/)?([a-z0-9][a-z0-9_.-]*)(?::(\d+))?(\/.*)?$/.exec(input);
  if (!match) throw new ContainerError('EINVAL', `呼べるのは http://コンテナ:ポート/ の形だけです: ${input}`);
  const [, name, port = '80', path = '/'] = match;
  if (name !== 'localhost') return `/@${name}/${port}${path}`;
  // コンテナの中では、localhost はそのコンテナ自身を指す
  if (from) return `/@${from}/${port}${path}`;
  throw new ContainerError('EINVAL', 'localhost ではなく、コンテナの名前で呼んでください。例: http://api:3000/');
}
