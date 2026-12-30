import { ContainerError } from '../core/errors.js';
import { parseOptions, usage } from './parse.js';

/** @param from コンテナの中から送るときの、そのコンテナの名前 */
export async function curl(args, { fetch, from }) {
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
  const response = await fetch(containerUrl(urls[0], from), {
    method, body: options['-d'], headers: from ? { 'x-container-from': from } : {},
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
