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

### データを残す（ボリューム）

コンテナの中で作ったファイルは、`rm` すると消えます。残したいデータはボリュームに置きます。

```
$ run --name api2 -v users:/data api
$ curl -X POST -d '{"name":"Alice"}' http://api2:3000/users
$ rm -f api2
$ run --name api3 -v users:/data api
$ curl http://api3:3000/users
[{"id":1,"name":"Alice"}]
```

- `-v 名前:/パス` のボリュームは、なければ作られます。`:ro` を付けると読み取り専用です。
- 複数のコンテナで同じボリュームを使えます。
- `volume ls` で一覧、`volume inspect 名前` で中のファイル、`volume rm 名前` で削除です。使っているコンテナがある間は消せません。

### 設定を渡す（環境変数）

`run -e 名前=値` で渡し、サーバーでは `ctx.env.名前` か `process.env.名前` で読みます。コンテナの中のターミナルでは、`env` で一覧を見られ、`$名前` が値に置き換わります。後から変えるには、コンテナを作り直します。

## 自分のコードを動かす

「ブラウザ」のタブで `open` と打ち、フォルダーを選ぶと、その中身がコンテナになります。ファイルを保存すると自動で反映され、サーバーが起動し直し、開いている画面も再読み込みされます。

| フォルダーの直下にあるもの | 動き方 |
|---|---|
| `container.json` | 書かれたとおりに動かす |
| `server.js`、`server.ts`、`server.tsx` など | 3000番のサーバーとして動かす |
| `main.py`、`app.py` | 8000番のPythonのサーバーとして動かす |
| `Main.java` | 8080番のJavaのサーバーとして動かす |
| `main.wasm` | 8080番のサーバーとして動かす（WASI） |
| `index.html` | 静的サイトとして8080番で配信する |

```json
{
  "servers": { "3000": "server.js", "3001": "admin.js" },
  "env": { "GREETING": "hello" },
  "volumes": ["notes:/data"]
}
```

`env` と `volumes` は省けます。`container.json` を変えたときは、`rm -f` してから `open` し直すと反映されます（ボリュームのデータは残ります）。

- `open` はフォルダーを読むだけで、書き込みません。ターミナルやサーバーが変えたファイルは、フォルダーには戻りません（`edit` のエディターで保存したときだけ変わります）。
- `.` で始まるファイルと `node_modules` は取り込みません。上限は2000ファイル、50MBです。
- 画面の再読み込みでは、入力中の内容などは消えます。サーバーの起動に失敗したときは、前の画面のまま残ります。
- `console.log` の内容は `logs コンテナ` で見られます。起動時などのエラーは自動で表示されます。

### 複数のコンテナをまとめて動かす（Compose）

`compose.yaml` のあるフォルダーを `open` すると、中に書いたコンテナがまとめて動きます。試すには、付属の [examples/memo](examples/memo) を選んでください。

```yaml
services:
  web:
    build: ./web          # フォルダー。中身の決まりは、1つだけ動かすときと同じ
    depends_on: [api]
  api:
    build: ./api
    environment:
      GREETING: こんにちは
    volumes:
      - data:/data
volumes:
  data:
```

- コンテナの名前は `memo-api` のように、フォルダー名とサービス名をつないだものになります。
- 同じ `compose.yaml` の中では、サービス名で呼べます。サーバーからは `fetch('http://api:3000/')`、画面からは `fetch('/@api/3000/')` です。
- コードの変更は自動で反映されます。`compose.yaml` を変えたときは `compose up` と打つと、変わったコンテナだけを作り直します。
- `compose down` で消します。ボリュームのデータは残ります（`compose down -v` で一緒に消します）。
- ほかに `compose ps` `logs` `stop` `start` `restart` `ls` があります。プロジェクトが複数あるときは `compose -p memo up` のように選びます。`down` や `logs` などは、コンテナの残っているプロジェクトが1つなら、選ばなくても動きます。
- 使わなくなったプロジェクトは、`compose -p memo forget` で一覧から外せます。
- 使えるのは `build` `image` `environment` `volumes` `depends_on` です。`ports` などは読み飛ばします。`command`、`env_file`、`${名前}` の置き換えなどはエラーになります。

### Dockerfileからイメージを作る

`build -t 名前` と打ってフォルダーを選ぶと、直下の `Dockerfile` からイメージができます。試すには、付属の [examples/dockerfile](examples/dockerfile) を選んでください。

```
$ build -t hello
$ run --name h hello
$ history hello          # どの行で、どのレイヤーができたか
```

`src/server.js` を書き換えてもう一度 `build -t hello` と打つと、変わった行から後だけを作り直します。前の結果を使った行には `CACHED` と出ます（`--no-cache` で全部作り直します）。フォルダーは覚えているので、2回目からは選びません。選び直すには、`rmi` で消してから作ります。

| 命令 | 使い方 |
|---|---|
| `FROM` | `base`（JavaScriptのサーバー）、`python`、`java`、`static`（静的サイト）、自分で作ったイメージ。Docker Hubのイメージは使えない |
| `COPY` | `*` と `?` も使える。`.` で始まるもの、`node_modules`、`Dockerfile` は取り込まない |
| `RUN` | `npm install`、`pip install`、`javac` と、コンテナのターミナルにあるコマンド。`&&` でつなげる。`apt-get` などは使えない |
| `CMD` | サーバーのファイル1つだけ。`["node", "server.js"]`、`["uvicorn", "main:app", "--port", "80"]`、`["java", "Main"]`、`["/main.wasm"]` のように書く |
| `EXPOSE` | サーバーのポート。省くと、もとのイメージと同じか、3000番（Pythonは8000番、Javaは8080番） |
| `WORKDIR` `ENV` | Dockerと同じ |

- `LABEL` `USER` などは読み飛ばします。`ENTRYPOINT`、`ADD`、`ARG`、マルチステージビルドなどはエラーになります。
- **保存しても自動では反映されません。** `build` して、コンテナを作り直してください。書きながら試すときは `open` が向いています。
- Composeの `build:` のフォルダーに `Dockerfile` があれば、それを使います。コードを変えたら `compose up` と打ちます。
- `open` は `Dockerfile` を見ません。

ほかに、`diff コンテナ`（イメージから変わったファイル）、`tag`、`rmi` があります。

### イメージを人に渡す

`save` でイメージを1つのファイルにし、受け取った人が `load` で読み込みます。

```
$ save hello             # hello.tar がダウンロードされる
$ load                   # 受け取った人が打ち、ファイルを選ぶ
$ run --name h hello
```

- npmパッケージも入っているので、受け取った人はオフラインでも動かせます。
- コンテナの中で変えたものを渡すには、先に `commit コンテナ 新しい名前` でイメージにします。ボリュームのデータは入りません。
- 複数まとめるには `save hello api`、ファイル名を決めるには `save -o lesson1.tar hello` と打ちます。
- `ENV` の値やファイルの中身は、受け取った人がすべて読めます。秘密の情報を入れないでください。
- **信頼できる人から受け取ったものだけを `run` してください。** コンテナの間に隔離がないため、ほかのコンテナのデータも読み書きできます。
- 本物のDockerで作ったイメージは読み込めません。

### npmパッケージを使う

`package.json` の `dependencies` に書くと、起動時と保存時に自動で入ります。`import { Hono } from 'hono'` のように、名前で読み込めます。

コンテナのターミナルでは `npm install パッケージ`、`npm uninstall パッケージ`、`npm ls` が使えます。手元の `package.json` は書き換わりません。

- [jsDelivr](https://www.jsdelivr.com/) がブラウザ向けに変換したものを取得します。入れるときだけ通信し、その後はオフラインでも動きます。
- `express` のように、Node.jsの機能（`node:net` など）を使うものは動きません。
- `npm run` などのスクリプト、`devDependencies`、`package-lock.json` には対応していません。バージョンを固定するには、`"4.13.28"` のように書いてください。

### TypeScriptとJSXを使う

`.ts`、`.tsx`、`.jsx` は、そのまま動きます。手元での変換は要りません。静的サイトの `index.html` からも、`<script type="module" src="/src/main.tsx">` のように読み込めます。

- 型の誤りは調べません。エディターの表示か `tsc --noEmit` で確認してください。文法の誤りは、行番号付きで表示されます。
- `import './App'` のように、拡張子を省けます。
- 静的サイトでは、`public` フォルダーの中身を直下にあるものとして配信します（`public/icons.svg` は `/icons.svg`）。
- 静的サイトのコードでは、CSSと画像も `import` できます。CSS Modulesには対応していません。
- JSXは、指定がなければReactのものとして変換します。変えるには、`tsconfig.json` の `jsxImportSource` に `hono/jsx` や `preact` などを書きます。
- `namespace`、デコレーター、`tsconfig.json` の `paths`、`import.meta.env` には対応していません。

### Pythonを使う

`main.py`（または `app.py`）のあるフォルダーを `open` すると、中の `app` をサーバーとして動かします。FastAPI、Flask、Djangoが使えます。試すには、付属の [examples/python-api](examples/python-api) を選んでください。

```python
from fastapi import FastAPI

app = FastAPI()

@app.get("/")
def index():
    return {"message": "こんにちは"}
```

- パッケージは `requirements.txt` に書くと自動で入ります。コンテナのターミナルでは `pip install パッケージ`、`pip list` が使えます。
- サーバーではないプログラムは、`python ファイル名` や `python -c "print(1)"` で動かします。60秒で止まります。
- ほかのコンテナは、`requests.get("http://api:3000/")` のように呼べます（`httpx`、標準の `urllib.request` も同じ）。
- データベースは、標準の `sqlite3` が使えます。ファイルをボリュームに置けば、コンテナを消しても残ります。

本物のPython（3.14）をWebAssemblyに変換した [Pyodide](https://pyodide.org/) で動かしています。

- 初めて使うときに、実行環境（約6MB）をjsDelivrから取得して保存します。`pull python` で先に済ませておけます。`save` したファイルには含まれないので、受け取った人も1度は取得が要ります。
- 起動と、保存した後の起動し直しに数秒かかります。
- スレッド、別のプログラムの起動、データベースなどへの直接の接続（TCP）は使えません。
- C言語などの部品を含むパッケージは、Pyodide用のものがあるとき（`numpy`、`pandas`、`pydantic` など）だけ使えます。`psycopg2` は使えません。
- ファイルの変更は、1回の通信が終わるたびに保存されます。同じボリュームを使うほかのコンテナの変更は、起動し直すまで見えません。

### Javaを使う

`Main.java` のあるフォルダーを `open` すると、コンパイルして動かします。Java標準の `HttpServer` で8080番を待ち受けてください。試すには、付属の [examples/java-api](examples/java-api) を選んでください。

- フォルダーの中の `.java` をすべてコンパイルします。ライブラリは、jarを `lib/` に置くと使えます。
- 保存すると、JVMを起動したまま、プログラムだけを最初から動かし直します。
- サーバーではないプログラムは、コンテナのターミナルで `java ファイル名.java` と打って動かします。`javac` も使えます。
- ほかのコンテナは、`HttpClient` や `new URL("http://api:3000/")` で呼べます。

[CheerpJ](https://cheerpj.com/)（Java 21）で動かしています。

- **CheerpJはオープンソースではありません。** 無料で使えるのは、個人、1人だけの会社、非商用のオープンソースで、「Built with CheerpJ」の表示が条件です。それ以外は[ライセンスのページ](https://cheerpj.com/licensing/)を確かめてください。Javaのコンテナを使わなければ、読み込みません。
- 同梱や保存ができないので、使うたびに配布元（cjrtnc.leaningtech.com）へ接続します。初回は約20MBを取得します。`pull java` で、先にブラウザのキャッシュに入れておけます。
- Javaから見えるのは、作業フォルダーの中だけです。ファイルは `data/memo.txt` のように `/` から始めずに書き、ボリュームは `/app/data` のように作業フォルダーの中に置いてください。
- `uploads` と `downloads` という名前のフォルダーは、作業フォルダーの直下では使えません。
- 実行中の例外には、行番号が出ません（コンパイルのエラーには出ます）。
- 別のスレッドで動き続ける処理は、保存しても止まりません。`restart` で止まります。
- Spring BootやMaven、Gradle、`java -jar` には対応していません。

### Go、Rust、Cなどを使う（WASI）

手元で `.wasm` に変換したプログラムを動かせます。変換は、ブラウザの中ではできません。試すには、付属の [examples/wasi-api](examples/wasi-api)（Rust）を選んでください。

| 言語 | 変換のしかた |
|---|---|
| Go | `GOOS=wasip1 GOARCH=wasm go build -o main.wasm` |
| Rust | `rustup target add wasm32-wasip1` の後に `rustc --target wasm32-wasip1 main.rs` |
| C、C++ | [wasi-sdk](https://github.com/WebAssembly/wasi-sdk) の `clang` |

**サーバー**は、CGIという古くからの形で書きます。リクエストが届くたびに、プログラムが1回動いて終わります。Goなら、標準の `net/http/cgi` がそのまま使えます。

```go
func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintln(w, "こんにちは", r.URL.Path)
	})
	cgi.Serve(nil) // http.ListenAndServe の代わり
}
```

- `main.wasm` のあるフォルダーを `open` すると動きます。作り直すと、自動で反映されます。
- コンテナのターミナルで `./main.wasm 引数` と打つと、コマンドとして動きます。60秒で止まります。
- `/data` のような絶対パスも、ボリュームも使えます。
- 変数の値は、次のリクエストには残りません。残すものはファイルに書いてください。
- ほかのコンテナの呼び出し、スレッド、シンボリックリンクは使えません。
- CやRustでは、`data/a.txt` のような相対パスの最初の名前が、`/data` のようにコンテナの最上位にもあると、そちらを指します。`..` で作業フォルダーの外に出ることもできません。
- 使えるのは preview 1（`wasip1`）です。コンポーネント（`wasip2`）には対応していません。

## ブラウザの中で編集する

最初に1度だけ、このフォルダーで `npm install` を実行します（エディターの本体は約60MBです）。使わなければ要りません。

「ブラウザ」のタブで `edit api`、またはコンテナのターミナルで `edit server.js` と打つと、別タブでVS Codeが開きます。`Ctrl+S`（Macは `⌘S`）で保存すると、サーバーが起動し直し、開いている画面も再読み込みされます。

`open` で作ったコンテナでは、**手元の実際のファイルが変わります**。

- 保存、移動、削除の前に確認が出ます。「次から確認しない」を選ぶと、そのコンテナでは出なくなります。
- 初めて書き込むときは、ブラウザからも許可を求められます。
- 手元のファイルが先に別の場所で変わっていたら、上書きせずに止めます。
- `.env` など取り込んでいないファイルと、空のフォルダーは、手元に反映しません。
- 拡張機能の追加、画面の日本語表示には対応していません。

入っているnpmパッケージは、型を使った補完と説明が出ます。型はjsDelivrから取得して保存し、エディターの中だけで使います。`@types/...` は、書かなくても探します。対象は、ソースから `import` しているパッケージだけです。

## コンテナを別々のタブで動かす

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

`ctx.env` は環境変数です。`ctx.fs` には `readFile` `writeFile` `appendFile` `mkdir` `rm` `readdir` `stat` `exists` があります。イメージの定義は [images/index.js](images/index.js) を見てください。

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
| `src/engine.js` | create / build / ps / stop / rm / commit など |
| `src/shell/` | ターミナルのコマンドの解釈。コンテナの外用と中用がある（画面に依存しない） |
| `src/compose/` | `compose.yaml` の読み取りと、複数のコンテナの起動 |
| `src/dockerfile/` | `Dockerfile` の読み取りと、イメージの作成 |
| `src/archive/` | イメージをtarにまとめる、tarから読み込む |
| `src/folder/` | 手元のフォルダーの読み込みと監視 |
| `src/build/` | TypeScriptとJSXの変換と、`import` 先の解決 |
| `src/python/` | Pythonの取得と起動、コンテナのファイルや通信とのつなぎ、`pip` |
| `src/java/` | Javaの起動と、コンテナのファイルや通信とのつなぎ。Javaの側は `bridge/` にあり、変えたら `build.sh` で `bridge.jar` を作り直す |
| `src/wasi/` | `.wasm` のプログラムに見せるOSの窓口（WASI）と、HTTPとのつなぎ（CGI） |
| `src/npm/` | npmパッケージの取得と、`import` の書き換え |
| `vendor/` | 同梱している外部のコード（es-module-lexer、sucrase、js-yaml） |
| `src/editor/` | ブラウザの中のエディター（VS Codeとのつなぎ込み） |
| `src/ui/` | 既定の画面（図とターミナル）、管理画面、コンテナのタブ |
| `sw.js` | 名前とポートから、該当するタブへ通信を渡すService Worker |

設計メモから変えた点と、確認したブラウザの挙動は [docs/prototype-notes.md](docs/prototype-notes.md) にあります。
