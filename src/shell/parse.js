import { ContainerError } from '../core/errors.js';

export const usage = (text) => new ContainerError('EUSAGE', `使い方: ${text}`);

// 1語の中の、置き換える部分: "..."、'...'、\文字、${NAME}、$NAME
const PARTS = /"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)|\$\{(\w+)\}|\$([A-Za-z_]\w*)/gs;
const IN_DOUBLE = /\\(["\\$`])|\$\{(\w+)\}|\$([A-Za-z_]\w*)/g;

/**
 * 1行を単語に分ける。引用符の外の記号は { op } として区別する。
 * @param env 渡すと、一重引用符の外の $NAME と ${NAME} を置き換える（ないものは空）
 * @returns {(string | { op: string })[]}
 */
export function tokenize(line, env) {
  const tokens = [];
  const expand = (text, name) => {
    if (!env) return text;
    return Object.hasOwn(env, name) ? env[name] : '';
  };
  // 引用符がつながった a"b c"d のような形も1語として扱う
  const pattern = /\s+|(>>|&&|\|\||[>|<;&])|((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s"'\\><|;&])+)/gsy;
  while (pattern.lastIndex < line.length) {
    const match = pattern.exec(line);
    if (!match) throw new ContainerError('ESYNTAX', '引用符が閉じていません');
    const [, op, word] = match;
    if (op) tokens.push({ op });
    else if (word !== undefined) {
      tokens.push(word.replace(PARTS, (text, double, single, escaped, braced, name) => (
        double?.replace(IN_DOUBLE, (inner, char, ...names) => char ?? expand(inner, names[0] ?? names[1]))
          ?? single ?? escaped ?? expand(text, braced ?? name))));
    }
  }
  return tokens;
}

/**
 * 先頭に並んだオプションを取り出す。最初の普通の単語から後ろには触れない
 * （run や exec では、そこから先がコンテナの中のコマンドになるため）。
 * @param lists 何度も書けるオプション。値は配列になる
 */
export function parseOptions(args, { flags = [], values = [], lists = [] } = {}) {
  const options = {};
  let i = 0;
  for (; i < args.length && /^-./.test(args[i]); i++) {
    const [name, inline] = args[i].startsWith('--') ? args[i].split(/=(.*)/s) : [args[i]];
    if (values.includes(name) || lists.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined) throw new ContainerError('EUSAGE', `${name} の値がありません`);
      options[name] = lists.includes(name) ? [...options[name] ?? [], value] : value;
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

/** 普通の単語の後ろに書いたオプションも取り出す（build -t 名前 . --no-cache など）。 */
export function parseMixedOptions(args, spec) {
  const options = {};
  const words = [];
  for (let rest = args; rest.length;) {
    const parsed = parseOptions(rest, spec);
    for (const [name, value] of Object.entries(parsed.options)) {
      options[name] = Array.isArray(value) ? [...options[name] ?? [], ...value] : value;
    }
    words.push(...parsed.rest.slice(0, 1));
    rest = parsed.rest.slice(1);
  }
  return { options, rest: words };
}
