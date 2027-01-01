ブラウザのテストで、配布元の代わりに返すファイル。

- `micropip-0.11.1-py3-none-any.whl`: Pyodide 314.0.8 の配布物をそのまま置いたもの（MPL-2.0）。https://github.com/pyodide/micropip
- `RedirectCheck.java`: `test/java.test.js` が使う、JDKで動かす確認用のプログラム
- `greeting-1.2.0-py3-none-any.whl`: テスト用に作った、関数が1つだけのパッケージ
- `wasi-check.wasm`: `wasi-check.rs` から `rustc --target wasm32-wasip1 -C opt-level=s -C strip=symbols --edition 2021 wasi-check.rs` で作ったもの
