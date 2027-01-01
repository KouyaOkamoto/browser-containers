package bridge;

/** JavaScriptの側（worker.js）で中身を用意する関数。 */
class Native {
  /** 実行するソースを待つ。{ ファイル名, 中身, ファイル名, 中身, … } */
  static native String[] sources();
  /** 進み具合を知らせる。 */
  static native void mark(String name);
  static native void print(String text, boolean isError);

  static native void listening(int port);
  /** 次のリクエストを待つ。"番号\nメソッド\nパス\n名前: 値\n…"。サーバーを止めるときは null */
  static native String next(int port);
  static native byte[] body(int id);
  static native void reply(int id, int status, String headers, byte[] body);

  /** ほかのサーバーを呼び、状態の番号を返す。つながらなければ 0。本文は fetched() で受け取る。 */
  static native int fetch(String url, String method, String headers, byte[] body);
  static native byte[] fetched();
}
