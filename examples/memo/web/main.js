// 同じ compose.yaml の中なら、サービスの名前（api）で呼べる
const API = '/@api/3000';
const list = document.querySelector('ul');

async function show(response) {
  const memos = await (await response).json();
  list.replaceChildren(...memos.map((text) => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
}

document.querySelector('form').onsubmit = async (event) => {
  event.preventDefault();
  const { memo } = event.target.elements;
  await show(fetch(`${API}/memos`, { method: 'POST', body: memo.value }));
  memo.value = '';
};

document.querySelector('#greeting').textContent = await (await fetch(`${API}/greeting`)).text();
await show(fetch(`${API}/memos`));
