// メモを1行ずつファイルに保存するAPI。GET /notes で一覧、POST /notes で追加。
// 作り方: rustc --target wasm32-wasip1 -C opt-level=s -C strip=symbols main.rs
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::{env, process::ExitCode};

const FILE: &str = "/data/notes.txt";

fn handle(method: &str, path: &str) -> io::Result<(u16, String)> {
    Ok(match (method, path) {
        ("GET", "/") => (200, "メモのAPIです。/notes を見てください\n".into()),
        ("GET", "/notes") => (200, fs::read_to_string(FILE).unwrap_or_default()),
        ("POST", "/notes") => {
            let mut text = String::new();
            io::stdin().read_to_string(&mut text)?;
            let line = text.replace('\n', " ");
            writeln!(OpenOptions::new().create(true).append(true).open(FILE)?, "{line}")?;
            (201, format!("追加しました: {line}\n"))
        }
        _ => (404, "ありません\n".into()),
    })
}

fn main() -> ExitCode {
    // リクエストは環境変数と標準入力で届く（CGI）
    let variable = |name| env::var(name).unwrap_or_default();
    match handle(&variable("REQUEST_METHOD"), &variable("PATH_INFO")) {
        Ok((status, body)) => {
            // ヘッダー、空の行、本文の順に出力すると、応答になる
            print!("Status: {status}\nContent-Type: text/plain; charset=utf-8\n\n{body}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}"); // logs で見られる
            ExitCode::FAILURE
        }
    }
}
