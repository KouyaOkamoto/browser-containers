import { el } from './dom.js';

const MAX_ENTRIES = 200;

/** 入力欄と履歴だけを受け持つ。コマンドの解釈は Shell が行う。 */
export class Terminal {
  #output;
  #shell;
  #queue = Promise.resolve();
  #history = [];
  #position = 0;

  constructor({ output, form, shell }) {
    this.#output = output;
    this.#shell = shell;
    const input = form.elements.namedItem('command');
    form.onsubmit = (event) => {
      event.preventDefault();
      const line = input.value.trim();
      input.value = '';
      if (line) this.run(line);
    };
    input.onkeydown = (event) => {
      // 日本語の変換中は、上下キーを候補選びに使わせる
      if (event.isComposing || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const next = this.#position + (event.key === 'ArrowUp' ? -1 : 1);
      this.#position = Math.max(0, Math.min(this.#history.length, next));
      input.value = this.#history[this.#position] ?? '';
      input.setSelectionRange(input.value.length, input.value.length);
    };
  }

  /** 前のコマンドが終わってから実行する。 */
  run(line) {
    if (this.#history.at(-1) !== line) this.#history.push(line);
    this.#position = this.#history.length;
    const result = this.#queue.then(async () => {
      if (line === 'clear') {
        this.#output.replaceChildren();
        return { ok: true, output: '' };
      }
      this.#print('command', `$ ${line}`);
      const outcome = await this.#shell.run(line);
      if (outcome.output) this.#print(outcome.ok ? 'result' : 'error', outcome.output);
      return outcome;
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  #print(className, text) {
    this.#output.append(el('div', { className }, text.replace(/\n$/, '')));
    while (this.#output.children.length > MAX_ENTRIES) this.#output.firstChild.remove();
    this.#output.scrollTop = this.#output.scrollHeight;
  }
}
