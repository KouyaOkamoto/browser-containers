// WASIの窓口を、Rustの標準ライブラリを通して確かめるプログラム。main.wasm の作り方は README.md にある。
use std::io::{Read, Seek, SeekFrom, Write};
use std::time::{Duration, Instant, SystemTime};
use std::{env, fs, path::Path, thread};

fn main() {
    let args: Vec<String> = env::args().collect();
    println!("args {:?} {:?}", args, env::var("NAME"));
    println!("read {:?} {:?}", fs::read_to_string("hello.txt"), fs::read_to_string("/app/hello.txt"));
    println!("outside {:?}", fs::read_to_string("../app/hello.txt").map_err(|e| e.kind()));

    fs::create_dir_all("many/deep").unwrap();
    for i in 0..300 {
        fs::write(format!("many/file-{i:04}"), "x").unwrap();
    }
    let mut names: Vec<_> = fs::read_dir("many").unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names.dedup();
    println!("list {} {} {}", names.len(), names[0], names[300]);
    println!("not empty {:?}", fs::remove_dir("many").map_err(|e| e.kind()));
    fs::remove_dir_all("many").unwrap();
    println!("exists {} {}", Path::new("many").exists(), Path::new("/data").exists());

    println!("errors {:?} {:?} {:?}",
        fs::File::open("hello.txt/").map(|_| ()).map_err(|e| e.kind()),
        fs::write("/app", "x").map_err(|e| e.kind()),
        fs::OpenOptions::new().write(true).create_new(true).open("hello.txt").map(|_| ()).map_err(|e| e.kind()));

    let mut file = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open("/data/edit.txt").unwrap();
    file.write_all(b"0123456789").unwrap();
    file.seek(SeekFrom::Start(2)).unwrap();
    file.write_all(b"ab").unwrap();
    file.seek(SeekFrom::End(-3)).unwrap();
    let mut rest = String::new();
    file.read_to_string(&mut rest).unwrap();
    file.set_len(6).unwrap();
    println!("edit {rest} {:?}", fs::read_to_string("/data/edit.txt"));

    fs::rename("/data/old", "/data/new").unwrap();
    fs::remove_file("gone.txt").unwrap();
    println!("copy {:?} {:?}", fs::copy("hello.txt", "/tmp/c.txt"), fs::read_to_string("/tmp/c.txt"));
    let modified = fs::metadata("/data/edit.txt").unwrap().modified().unwrap();
    println!("time {}", SystemTime::now().duration_since(modified).unwrap() < Duration::from_secs(5));
    let start = Instant::now();
    thread::sleep(Duration::from_millis(50));
    println!("sleep {}", start.elapsed() >= Duration::from_millis(50));

    match args.get(1).map(String::as_str) {
        Some("exit") => std::process::exit(3),
        Some("panic") => panic!("だめ"),
        _ => {}
    }
}
