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

`api` と `web` を順に `run` し、`web` のタブでポート `8080` のリンクを開くと、`api` のデータを使う画面が出ます。

### 教材ページ

`http://localhost:8000/playground.html` では、`web` と `api` を1つのタブの中で動かし、通信の流れとレイヤーの変化を図で見られます。左の「実験」を上から順に試してください。

画面下の「ターミナル」では、`ps` `run` `exec` `commit` `curl` などのdocker風のコマンドを打てます。結果はすぐ図に反映されます。一覧は `help` で見られます。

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
| `src/shell.js` | docker風のコマンドの解釈（画面に依存しない） |
| `src/ui/` | 管理画面、コンテナのタブ、教材ページ |
| `sw.js` | 名前とポートから、該当するタブへ通信を渡すService Worker |

設計メモから変えた点と、確認したブラウザの挙動は [docs/prototype-notes.md](docs/prototype-notes.md) にあります。
