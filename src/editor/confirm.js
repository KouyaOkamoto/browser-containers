let current; // 開いているダイアログ { answer, add }

const TEMPLATE = `<form method="dialog">
  <h2>手元のファイルを変更しますか？</h2>
  <p></p>
  <ul></ul>
  <label><input type="checkbox"> <span>このコンテナでは、次から確認しない</span></label>
  <footer>
    <button value="no" autofocus>いいえ</button>
    <button value="yes">はい</button>
  </footer>
</form>`;

/**
 * 手元のファイルを変更してよいか尋ねる。
 * 「すべて保存」のように続けて呼ばれたら、開いているダイアログに項目を足し、答えを共有する。
 * @param items 変更の内容（例: 更新 src/App.tsx）
 * @returns {Promise<{ accepted: boolean, remember: boolean }>}
 */
export function confirmLocalChange(folder, items) {
  current ??= show(folder);
  current.add(items);
  return current.answer;
}

function show(folder) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm';
  dialog.innerHTML = TEMPLATE;
  dialog.querySelector('p').textContent = `このコンテナは、手元の「${folder}」フォルダーから作られています。続けると、フォルダーの中の実際のファイルが変わります。`;
  // エディターのショートカットが、ダイアログの裏で動かないようにする
  for (const type of ['keydown', 'keypress', 'keyup']) dialog.addEventListener(type, (event) => event.stopPropagation());
  // VS Codeの配色の変数は、この要素の中でだけ使える
  (document.querySelector('.monaco-workbench') ?? document.body).append(dialog);
  const opener = document.activeElement;
  dialog.showModal();
  return {
    add(items) {
      dialog.querySelector('ul').append(...items.map((item) => (
        Object.assign(document.createElement('li'), { textContent: item }))));
    },
    answer: new Promise((resolve) => {
      dialog.addEventListener('close', () => {
        const accepted = dialog.returnValue === 'yes'; // Escでは空になる
        const remember = accepted && dialog.querySelector('input').checked;
        dialog.remove();
        opener?.focus();
        current = undefined;
        resolve({ accepted, remember });
      }, { once: true });
    }),
  };
}
