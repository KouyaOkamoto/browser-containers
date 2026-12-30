import { ContainerError } from '../core/errors.js';

export const usage = (text) => new ContainerError('EUSAGE', `使い方: ${text}`);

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
export function parseOptions(args, { flags = [], values = [] } = {}) {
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
