const MOTD = '/@api/3000/motd';
const NAMES = ['Alice', 'Bob', 'Carol', 'Dave'];
let next = 0;

/**
 * 「実験」の一覧。上から順に試すと、通信 → 書き込み → レイヤー → 停止と進む。
 * request は fetch の引数。screen は web の画面の読み込み、stop は止めるコンテナの名前。
 */
export const experiments = [
  {
    title: 'web の画面を開く',
    look: 'web が返すのは画面だけです。データは、画面が api に直接取りに行きます。',
    screen: true,
  },
  {
    title: 'api にユーザーを追加する',
    look: 'api の書き込み層に /data/users.json が現れます。web の側は変わりません。1をもう一度押すと、画面にも出ます。',
    request: () => ['/@api/3000/users', {
      method: 'POST', body: JSON.stringify({ name: NAMES[next++ % NAMES.length] }),
    }],
  },
  {
    title: 'web に、ユーザーの人数を聞く',
    look: '今度は web のサーバーが api を呼びます。通信が入れ子になります。',
    request: () => ['/@web/8080/user-count'],
  },
  {
    title: 'api の /etc/motd を書き換える',
    look: '共有レイヤーは変わらず、api の書き込み層に新しいファイルができます（copy-up）。',
    request: () => [MOTD, { method: 'PUT', body: 'api が書き換えたメッセージ' }],
  },
  {
    title: 'web から見た /etc/motd を読む',
    look: 'web には元の内容が見えたままです。',
    request: () => ['/@web/8080/motd'],
  },
  {
    title: 'api の /etc/motd を消す',
    look: '共有レイヤーのファイルは残り、api の書き込み層に「削除の印」が付きます（whiteout）。',
    request: () => [MOTD, { method: 'DELETE' }],
  },
  {
    title: 'api を止める',
    look: '止めても書き込み層は残ります。この後もう一度人数を聞くと、502になります。',
    stop: 'api',
  },
];
