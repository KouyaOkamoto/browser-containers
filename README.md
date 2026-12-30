# browser-containers

Dockerの操作感を、ブラウザの機能だけで作り直すコンテナ基盤の試作です。主な用途は、コンテナの仕組みを学ぶ教材と、小さなアプリの試運転を想定しています。Linuxや既存のDockerイメージは動きません。

- 1コンテナ = 1タブ。タブを閉じると停止し、データは残る
- 1サーバー = 1 Web Worker。1つのコンテナで複数のポートを開ける
- コンテナ同士は `fetch("/@api/3000/users")` のように名前で通信する
- 共有の読み取り専用レイヤーに、コンテナごとの書き込み層を重ねる

> [!WARNING]
> コンテナの間に、セキュリティ上の隔離はありません。同じオリジンの保存領域をすべて読み書きできるため、信頼できるコードだけを動かしてください。

## 使い方

Node.js 20以降と、PC版のChromium系ブラウザが必要です。

```sh
npm start        # http://localhost:8000/ を開く
```

上の図に、ブラウザ、Service Worker、コンテナの間の通信が出ます。下のターミナルで操作します。境目をドラッグすると高さを変えられます。

- **「ブラウザ」のタブ**: docker風のコマンドで、コンテナの外から操作する
- **コンテナのタブ**: 図のコンテナを押すと開く。その中で `ls` `cat` `cd` `curl` などを使う

どちらも、使えるコマンドは `help` で見られます。

```
$ run --name api2 api
（図の api2 を押す）
api2:/$ echo hello > /etc/motd
api2:/$ curl http://localhost:3000/motd
```

図のポート番号を押すと、そのサーバーをブラウザの新しいタブで開きます。点線の箱は停止中のコンテナです。

コンテナを1つずつ別のタブで動かすときは、`http://localhost:8000/manager.html` を使います。

## サーバーの書き方

```js
export default {
  async fetch(request, ctx) {
    await ctx.fs.appendFile('/access.log', `${request.url}\n`);
    ctx.log('受信しました');
    return new Response(`こちらは ${ctx.container}:${ctx.port}`);
  },
};
```

`ctx.fs` には `readFile` `writeFile` `appendFile` `mkdir` `rm` `readdir` `stat` `exists` があります。イメージの定義は [images/index.js](images/index.js) を見てください。

## テスト

```sh
npm install
npx playwright install chromium   # 初回のみ
npm test
```

## 構成

| 場所 | 役割 |
|---|---|
| `src/core/` | レイヤー型ファイルシステム、保存層、イメージ、ロック、イベント |
| `src/runtime/` | タブの中でコンテナとサーバーを動かす部分（画面に依存しない） |
| `src/engine.js` | create / ps / stop / rm / commit |
| `src/shell/` | ターミナルのコマンドの解釈。コンテナの外用と中用がある（画面に依存しない） |
| `src/ui/` | 既定の画面（図とターミナル）、管理画面、コンテナのタブ |
| `sw.js` | 名前とポートから、該当するタブへ通信を渡すService Worker |

設計メモから変えた点と、確認したブラウザの挙動は [docs/prototype-notes.md](docs/prototype-notes.md) にあります。
