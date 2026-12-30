import { el } from './dom.js';

const MAX_ENTRIES = 200;
const HEIGHT_KEY = 'bc:terminal-height';
const HEIGHT_STEP = 24;

/** タブ1つ分。結果、履歴、入力中の文字を、ほかのタブと分けて持つ。 */
class Session {
  #shell;
  #onExit;
  #output = el('div', { className: 'terminal-output' });
  #prompt = el('span', { className: 'terminal-prompt' });
  #input;
  #queue = Promise.resolve();
  #history = [];
  #position = 0;

  constructor({ label, shell, onExit }) {
    this.#shell = shell;
    this.#onExit = onExit;
    this.#output.setAttribute('role', 'log');
    this.#input = el('input', { autocomplete: 'off', spellcheck: false, placeholder: 'help' });
    this.#input.setAttribute('aria-label', `${label} のコマンド`);
    this.#input.setAttribute('autocapitalize', 'off');
    this.#input.onkeydown = (event) => this.#onKey(event);
    const form = el('form', {}, this.#prompt, this.#input);
    form.onsubmit = (event) => {
      event.preventDefault();
      const line = this.#input.value.trim();
      this.#input.value = '';
      if (line) this.#run(line);
    };
    this.panel = el('div', { className: 'terminal-session', hidden: true }, this.#output, form);
    this.panel.setAttribute('role', 'tabpanel');
    this.panel.setAttribute('aria-label', label);
    // 余白を押しても入力できるようにする。文字を選択しているときは邪魔しない
    this.panel.onclick = () => { if (getSelection().isCollapsed) this.focus(); };
    this.#prompt.textContent = shell.prompt;
  }

  focus() { this.#input.focus(); }

  print(className, text) {
    this.#output.append(el('div', { className }, text.replace(/\n$/, '')));
    while (this.#output.children.length > MAX_ENTRIES) this.#output.firstChild.remove();
    this.panel.scrollTop = this.panel.scrollHeight;
  }

  #onKey(event) {
    // 日本語の変換中は、上下キーを候補選びに使わせる
    if (event.isComposing || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const next = this.#position + (event.key === 'ArrowUp' ? -1 : 1);
    this.#position = Math.max(0, Math.min(this.#history.length, next));
    this.#input.value = this.#history[this.#position] ?? '';
    this.#input.setSelectionRange(this.#input.value.length, this.#input.value.length);
  }

  /** 前のコマンドが終わってから実行する。 */
  #run(line) {
    if (this.#history.at(-1) !== line) this.#history.push(line);
    this.#position = this.#history.length;
    this.#queue = this.#queue.then(async () => {
      if (line === 'clear') return this.#output.replaceChildren();
      this.print('command', `${this.#shell.prompt} ${line}`);
      const { ok, output, exit } = await this.#shell.run(line);
      if (exit) return this.#onExit();
      if (output) this.print(ok ? 'result' : 'error', output);
      this.#prompt.textContent = this.#shell.prompt;
    }).catch((error) => this.print('error', error.message));
  }
}

/** ターミナルの領域。タブの切り替えと、高さの調整を受け持つ。コマンドの解釈は shell が行う。 */
export class Terminal {
  #root;
  #tabs;
  #separator;
  #sessions = new Map(); // キー → { session, tab }
  #current;

  /** @param root 中に separator、tablist を持つ要素 */
  constructor(root) {
    this.#root = root;
    this.#tabs = root.querySelector('[role=tablist]');
    this.#separator = root.querySelector('[role=separator]');
    this.#tabs.onkeydown = (event) => this.#onTabKey(event);
    this.#setUpResize();
  }

  /** タブを開いて切り替える。すでに開いていれば切り替えるだけ。 */
  open(key, { label, createShell, closable = true }) {
    if (!this.#sessions.has(key)) {
      const session = new Session({ label, shell: createShell(), onExit: () => this.close(key) });
      const select = el('button', { type: 'button', onclick: () => this.#select(key) }, label);
      select.setAttribute('role', 'tab');
      select.dataset.key = key;
      const tab = el('span', { className: 'terminal-tab' }, select);
      if (closable) {
        const close = el('button', { type: 'button', onclick: () => this.close(key) }, '×');
        close.setAttribute('aria-label', `${label} のタブを閉じる`);
        tab.append(close);
      }
      this.#sessions.set(key, { session, tab, select, closable });
      this.#tabs.append(tab);
      this.#root.append(session.panel);
    }
    this.#select(key);
  }

  close(key) {
    const { session, tab, closable } = this.#sessions.get(key) ?? {};
    if (!closable) return;
    const keys = [...this.#sessions.keys()];
    const neighbor = keys[keys.indexOf(key) - 1];
    this.#sessions.delete(key);
    tab.remove();
    session.panel.remove();
    if (this.#current === key) this.#select(neighbor);
  }

  /** コマンドの結果とは別に、知らせを出す。@param className 'result' | 'error' */
  print(key, className, message) { this.#sessions.get(key).session.print(className, message); }

  /** なくなったコンテナのタブを閉じ、停止中のものは薄く表示する。@param states Map(キー → 実行中か) */
  sync(states) {
    for (const [key, { tab, closable }] of [...this.#sessions]) {
      if (!closable) continue;
      if (states.has(key)) tab.classList.toggle('stopped', !states.get(key));
      else this.close(key);
    }
  }

  #select(key) {
    this.#current = key;
    for (const [other, { session, tab, select }] of this.#sessions) {
      const selected = other === key;
      session.panel.hidden = !selected;
      tab.classList.toggle('selected', selected);
      select.setAttribute('aria-selected', selected);
      select.tabIndex = selected ? 0 : -1;
    }
    this.#sessions.get(key).session.focus();
  }

  #onTabKey(event) {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const keys = [...this.#sessions.keys()];
    const step = event.key === 'ArrowRight' ? 1 : -1;
    const next = keys[(keys.indexOf(this.#current) + step + keys.length) % keys.length];
    this.#select(next);
    this.#sessions.get(next).select.focus();
  }

  #setUpResize() {
    const separator = this.#separator;
    const resize = (height) => {
      // 上限と下限はCSSで決め、実際に収まった高さを覚える
      this.#root.style.setProperty('--terminal-height', `${height}px`);
      const actual = Math.round(this.#root.offsetHeight);
      separator.setAttribute('aria-valuenow', actual);
      return actual;
    };
    const save = () => localStorage.setItem(HEIGHT_KEY, this.#root.offsetHeight);
    const saved = Number(localStorage.getItem(HEIGHT_KEY));
    resize(saved || this.#root.offsetHeight);

    separator.onpointerdown = (event) => {
      event.preventDefault(); // 文字の選択を始めさせない
      separator.setPointerCapture(event.pointerId);
      const offset = event.clientY - this.#root.getBoundingClientRect().top;
      separator.onpointermove = (move) => resize(innerHeight - move.clientY + offset);
    };
    separator.onlostpointercapture = () => {
      separator.onpointermove = null;
      save();
    };
    separator.onkeydown = (event) => {
      const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
      if (!direction) return;
      event.preventDefault();
      resize(this.#root.offsetHeight + direction * HEIGHT_STEP);
      save();
    };
  }
}
