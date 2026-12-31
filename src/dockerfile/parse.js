import { ContainerError } from '../core/errors.js';

/**
 * Dockerfileを命令に分ける。行末の \ による続きと、# のコメントに対応する。
 * @returns {{ line: number, name: string, args: string, text: string }[]}
 */
export function parseDockerfile(source) {
  const instructions = [];
  let current;
  source.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*#/.test(raw) || !raw.trim()) return;
    const isContinued = /\\\s*$/.test(raw);
    const part = raw.replace(/\\\s*$/, '').trim();
    if (current) current.text += ` ${part}`;
    else current = { line: i + 1, text: part };
    if (isContinued) return;
    instructions.push(current);
    current = undefined;
  });
  if (current) instructions.push(current);
  return instructions.map(({ line, text }) => {
    const [, name, args = ''] = /^(\S+)(?:\s+(.*))?$/s.exec(text.trim());
    return { line, name: name.toUpperCase(), args, text: text.trim() };
  });
}

/** ["node", "server.js"] の形なら配列にする。そうでなければ undefined。 */
export function parseJsonForm(args) {
  if (!args.startsWith('[')) return undefined;
  try {
    const list = JSON.parse(args);
    if (Array.isArray(list) && list.every((item) => typeof item === 'string')) return list;
  } catch { /* 下で知らせる */ }
  throw new ContainerError('ESYNTAX', '[ ] の中は、二重引用符で囲んだ文字を , で区切って書いてください');
}
