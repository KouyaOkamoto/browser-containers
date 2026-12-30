import { el } from './dom.js';

const MAX_ENTRIES = 200;

/** 入力欄と結果の表示だけを受け持つ。コマンドの解釈は Shell が行う。 */
export class Terminal {
  #panel;
  #output;
  #shell;
  #queue = Promise.resolve();
  #history = [];
  #position = 0;

  constructor({ panel, output, close, form, shell }) {
    this.#panel = panel;
    this.#output = output;
    this.#shell = shell;
    const input = form.elements.namedItem('command');
    form.onsubmit = (event) => {
      event.preventDefault();
      const line = input.value.trim();
      input.value = '';
      if (line) this.#run(line);
    };
    close.onclick = () => {
      panel.hidden = true;
      input.focus();
    };
    input.onkeydown = (event) => {
      // 日本語の変換中は、これらのキーを変換の操作に使わせる
      if (event.isComposing) return;
      if (event.key === 'Escape') panel.hidden = true;
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const next = this.#position + (event.key === 'ArrowUp' ? -1 : 1);
      this.#position = Math.max(0, Math.min(this.#history.length, next));
      input.value = this.#history[this.#position] ?? '';
      input.setSelectionRange(input.value.length, input.value.length);
    };
  }

  showError(message) { this.#print('error', message); }

  /** 前のコマンドが終わってから実行する。 */
  #run(line) {
    if (this.#history.at(-1) !== line) this.#history.push(line);
    this.#position = this.#history.length;
    this.#queue = this.#queue.then(async () => {
      if (line === 'clear') {
        this.#output.replaceChildren();
        this.#panel.hidden = true;
        return;
      }
      this.#print('command', `$ ${line}`);
      const { ok, output } = await this.#shell.run(line);
      if (output) this.#print(ok ? 'result' : 'error', output);
    }).catch((error) => this.showError(error.message));
  }

  #print(className, text) {
    this.#panel.hidden = false;
    this.#output.append(el('div', { className }, text.replace(/\n$/, '')));
    while (this.#output.children.length > MAX_ENTRIES) this.#output.firstChild.remove();
    this.#output.scrollTop = this.#output.scrollHeight;
  }
}
