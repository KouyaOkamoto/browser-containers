/**
 * 「実験」の一覧。上から順に試すと、通信 → 書き込み → レイヤー → 停止と進む。
 * command はターミナルで実行する。screen は web の画面の読み込み。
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
    command: `curl -i -d '{"name":"Alice"}' http://api:3000/users`,
  },
  {
    title: 'web に、ユーザーの人数を聞く',
    look: '今度は web のサーバーが api を呼びます。通信が入れ子になります。',
    command: 'curl -i http://web:8080/user-count',
  },
  {
    title: 'api の /etc/motd を書き換える',
    look: '共有レイヤーは変わらず、api の書き込み層に新しいファイルができます（copy-up）。',
    command: 'exec api sh -c "echo apiが書き換えました > /etc/motd"',
  },
  {
    title: 'web から見た /etc/motd を読む',
    look: 'web には元の内容が見えたままです。',
    command: 'exec web cat /etc/motd',
  },
  {
    title: 'api の /etc/motd を消す',
    look: '共有レイヤーのファイルは残り、api の書き込み層に「削除の印」が付きます（whiteout）。',
    command: 'exec api rm /etc/motd',
  },
  {
    title: 'api を止める',
    look: '止めても書き込み層は残ります。この後もう一度人数を聞くと、502になります。',
    command: 'stop api',
  },
];
