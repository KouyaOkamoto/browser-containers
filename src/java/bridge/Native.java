package bridge;

/** JavaScriptの側（natives.js）で中身を用意する関数。 */
class Native {
  /** 次にすることを待つ。{ "serve" | "run" | "javac", 引数… } */
  static native String[] command();
  /** 頼まれたことが終わった。serve では、main が返ったとき。 */
  static native void done(boolean isOk);
  /** { 名前, 値, 名前, 値, … } */
  static native String[] environment();
  static native void print(String text, boolean isError);

  static native void listening(int port);
  /** 次のリクエストを待つ。"番号\nメソッド\nパス\n名前: 値\n…"。サーバーを止めるときは null */
  static native String next(int port);
  static native byte[] body(int id);
  static native void reply(int id, int status, String headers, byte[] body);

  /** ほかのサーバーを呼び、番号を返す。結果は次の3つで受け取る。本文は最後に受け取ること。 */
  static native int fetch(String url, String method, String headers, byte[] body);
  /** つながらなければ 0 */
  static native int fetchedStatus(int id);
  static native String fetchedHeaders(int id);
  static native byte[] fetchedBody(int id);

  /** 作業フォルダーの中身。"d相対パス" か "f相対パス"。親が先に来る */
  static native String[] tree();
  /** 前に呼んだ後で、コンテナの側で変わったもの。なくなったものは "-相対パス" */
  static native String[] changes();
  static native byte[] read(String path);
  static native void write(String path, byte[] body);
  static native void mkdir(String path);
  static native void remove(String path);
}
