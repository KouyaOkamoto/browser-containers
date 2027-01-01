// WASI preview 1（wasi_snapshot_preview1）。プログラムがOSに頼むときの窓口を、メモリの上のファイルシステムで実装する。
// 仕様: https://github.com/WebAssembly/WASI/blob/main/legacy/preview1/docs.md
import { Directory, MemoryFile } from './memory-fs.js';

const E = { ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, NOTSUP: 58, PERM: 63 };
const TYPE = { character: 2, directory: 3, file: 4 };
const OPEN = { create: 1, directory: 2, exclusive: 4, truncate: 8 };
const APPEND = 1;
const RIGHTS_WRITE = 1n << 6n;
const ALL_RIGHTS = (1n << 29n) - 1n;

export class Exit extends Error {
  constructor(code) {
    super(`終了コード ${code}`);
    this.code = code;
  }
}

class WasiError extends Error {
  constructor(errno) {
    super(`errno ${errno}`);
    this.errno = errno;
  }
}
const fail = (errno) => { throw new WasiError(errno); };

/** 何もせずに待つ。Workerの中でしか使えない。 */
function sleep(milliseconds) {
  if (milliseconds <= 0) return;
  // SharedArrayBuffer はこのページでは作れないが、Wasmの共有メモリからは取り出せる
  const { buffer } = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

/**
 * WASIのプログラムを1回動かす。終わるまで、このスレッドは止まる。
 * @param module WebAssembly.Module
 * @param args 1つ目はプログラムの名前
 * @param env { 名前: 値 }
 * @param root 見せるファイルシステムの一番上（Directory）
 * @param cwd 相対パスの基準になる Directory
 * @param stdin Uint8Array
 * @param write 出力を受け取る (1か2, Uint8Array) => void
 * @returns 終了コード
 */
export function runWasi({ module, args, env = {}, root, cwd = root, stdin = new Uint8Array(), write }) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let memory;
  const view = () => new DataView(memory.buffer);
  const bytesAt = (pointer, length) => new Uint8Array(memory.buffer, pointer, length);
  const textAt = (pointer, length) => decoder.decode(bytesAt(pointer, length));

  // 番号 → { node, offset, isAppend, preopen }。0〜2は標準入出力
  const input = new MemoryFile(stdin);
  const table = new Map([
    [0, { node: input, offset: 0, isInput: true }],
    [1, { output: 1 }],
    [2, { output: 2 }],
  ]);
  // 見せるフォルダー。CやRustの標準ライブラリは、先頭の / を落としてから、前から一番長く一致するもの（同じ長さなら
  // 後のもの）を選ぶ。/ だけを見せると /data/a と data/a を見分けられないので、最上位のフォルダーも1つずつ見せる
  const tops = [...root.children].filter(([, { isDir }]) => isDir).map(([name, node]) => [`/${name}`, node]);
  for (const [preopen, node] of [['/', root], ...tops, ['.', cwd]]) table.set(table.size, { node, preopen });
  const get = (fd) => table.get(fd) ?? fail(E.BADF);
  const fileOf = (fd) => {
    const entry = get(fd);
    if (!entry.node) fail(E.BADF);
    if (entry.node.isDir) fail(E.ISDIR);
    return entry;
  };
  const directoryOf = (fd) => {
    const { node } = get(fd);
    if (!node?.isDir) fail(E.NOTDIR);
    return node;
  };

  /** フォルダーの番号とパスから、親・名前・中身を探す。 */
  function resolve(fd, pointer, length) {
    const path = textAt(pointer, length);
    const trail = [directoryOf(fd)];
    const names = path.split('/').filter((name) => name && name !== '.');
    let name = '';
    for (const [i, part] of names.entries()) {
      const parent = trail.at(-1);
      if (part === '..') {
        if (trail.length === 1) fail(E.PERM); // 見せたフォルダーの外には出られない
        trail.pop();
        name = '';
        continue;
      }
      const child = parent.children.get(part);
      if (i === names.length - 1) return { parent, name: part, node: child, mustBeDir: path.endsWith('/') };
      if (!child) fail(E.NOENT);
      if (!child.isDir) fail(E.NOTDIR);
      trail.push(child);
      name = part;
    }
    return { parent: trail.at(-2), name, node: trail.at(-1) };
  }
  const existing = (...place) => {
    const found = resolve(...place);
    if (!found.node) fail(E.NOENT);
    if (found.mustBeDir && !found.node.isDir) fail(E.NOTDIR);
    return found;
  };

  const vectors = (pointer, count) => Array.from({ length: count }, (_, i) => bytesAt(
    view().getUint32(pointer + i * 8, true), view().getUint32(pointer + i * 8 + 4, true)));
  const setSize = (pointer, value) => view().setUint32(pointer, value, true);
  const setLong = (pointer, value) => view().setBigUint64(pointer, BigInt(value), true);
  const nanoseconds = (milliseconds) => BigInt(Math.round(milliseconds * 1000)) * 1000n;

  function read(entry, pointer, count, offset) {
    let total = 0;
    for (const target of vectors(pointer, count)) {
      const part = entry.node.bytes.subarray(offset + total, offset + total + target.length);
      target.set(part);
      total += part.length;
      if (part.length < target.length) break;
    }
    return total;
  }

  function writeAll(entry, pointer, count, offset) {
    let total = 0;
    for (const source of vectors(pointer, count)) {
      if (!source.length) continue;
      if (entry.output) write(entry.output, source.slice());
      else entry.node.write(source, offset + total);
      total += source.length;
    }
    return total;
  }

  function writeStat(pointer, node) {
    const data = view();
    bytesAt(pointer, 64).fill(0);
    setLong(pointer + 8, node?.id ?? 0);
    data.setUint8(pointer + 16, !node ? TYPE.character : node.isDir ? TYPE.directory : TYPE.file);
    setLong(pointer + 24, 1);
    setLong(pointer + 32, node?.size ?? 0);
    for (const at of [40, 48, 56]) setLong(pointer + at, nanoseconds(node?.mtime ?? 0));
  }

  function setTimes(node, mtime, flags) {
    if (flags & 4) node.mtime = Number(mtime / 1000n) / 1000;
    if (flags & 8) node.mtime = Date.now();
  }

  const strings = (list) => list.map((text) => encoder.encode(`${text}\0`));
  const listSizes = (list) => (countPointer, sizePointer) => {
    setSize(countPointer, list.length);
    setSize(sizePointer, list.reduce((sum, { length }) => sum + length, 0));
  };
  const listGet = (list) => (pointers, buffer) => {
    for (const [i, bytes] of list.entries()) {
      setSize(pointers + i * 4, buffer);
      bytesAt(buffer, bytes.length).set(bytes);
      buffer += bytes.length;
    }
  };
  const argList = strings(args);
  const envList = strings(Object.entries(env).map((pair) => pair.join('=')));

  const functions = {
    args_sizes_get: listSizes(argList),
    args_get: listGet(argList),
    environ_sizes_get: listSizes(envList),
    environ_get: listGet(envList),

    clock_res_get: (id, pointer) => setLong(pointer, 1000),
    clock_time_get: (id, precision, pointer) => {
      setLong(pointer, nanoseconds(id === 0 ? performance.timeOrigin + performance.now() : performance.now()));
    },
    random_get: (pointer, length) => {
      for (let at = 0; at < length; at += 65536) crypto.getRandomValues(bytesAt(pointer + at, Math.min(65536, length - at)));
    },
    sched_yield: () => {},
    proc_exit: (code) => { throw new Exit(code); },
    proc_raise: () => fail(E.NOSYS),

    fd_advise: (fd) => { get(fd); },
    fd_allocate: (fd, offset, length) => {
      const { node } = fileOf(fd);
      if (node.size < Number(offset + length)) node.resize(Number(offset + length));
    },
    fd_close: (fd) => {
      get(fd);
      table.delete(fd);
    },
    fd_datasync: (fd) => { get(fd); },
    fd_sync: (fd) => { get(fd); },
    fd_fdstat_get: (fd, pointer) => {
      const { node, isAppend, isInput } = get(fd);
      const data = view();
      bytesAt(pointer, 24).fill(0);
      data.setUint8(pointer, !node || isInput ? TYPE.character : node.isDir ? TYPE.directory : TYPE.file);
      data.setUint16(pointer + 2, isAppend ? APPEND : 0, true);
      // 位置を動かせるもの（seek、tell）だけがファイル、という見分け方をするプログラムがある
      const rights = !node || isInput ? ALL_RIGHTS & ~0b100100n : ALL_RIGHTS;
      setLong(pointer + 8, rights);
      setLong(pointer + 16, ALL_RIGHTS);
    },
    fd_fdstat_set_flags: (fd, flags) => { get(fd).isAppend = Boolean(flags & APPEND); },
    fd_fdstat_set_rights: (fd) => { get(fd); },
    fd_filestat_get: (fd, pointer) => {
      const { node, isInput } = get(fd);
      writeStat(pointer, isInput ? undefined : node);
    },
    fd_filestat_set_size: (fd, size) => fileOf(fd).node.resize(Number(size)),
    fd_filestat_set_times: (fd, atime, mtime, flags) => setTimes(get(fd).node, mtime, flags),
    fd_pread: (fd, pointer, count, offset, result) => setSize(result, read(fileOf(fd), pointer, count, Number(offset))),
    fd_pwrite: (fd, pointer, count, offset, result) => setSize(result, writeAll(fileOf(fd), pointer, count, Number(offset))),
    fd_read: (fd, pointer, count, result) => {
      const entry = fileOf(fd);
      const length = read(entry, pointer, count, entry.offset);
      entry.offset += length;
      setSize(result, length);
    },
    fd_write: (fd, pointer, count, result) => {
      const entry = get(fd).output ? get(fd) : fileOf(fd);
      if (entry.isInput) fail(E.BADF);
      if (entry.isAppend) entry.offset = entry.node.size;
      const length = writeAll(entry, pointer, count, entry.offset);
      entry.offset += length;
      setSize(result, length);
    },
    fd_seek: (fd, offset, whence, result) => {
      const entry = fileOf(fd);
      if (entry.isInput) fail(70); // SPIPE
      const next = Number(offset) + [0, entry.offset, entry.node.size][whence];
      if (!(next >= 0)) fail(E.INVAL);
      entry.offset = next;
      setLong(result, next);
    },
    fd_tell: (fd, result) => setLong(result, fileOf(fd).offset),
    fd_renumber: (from, to) => {
      const entry = get(from);
      get(to);
      table.delete(from);
      table.set(to, entry);
    },
    fd_prestat_get: (fd, pointer) => {
      const { preopen = fail(E.BADF) } = get(fd);
      setSize(pointer, 0);
      setSize(pointer + 4, encoder.encode(preopen).length);
    },
    fd_prestat_dir_name: (fd, pointer, length) => {
      const { preopen = fail(E.BADF) } = get(fd);
      bytesAt(pointer, length).set(encoder.encode(preopen).subarray(0, length));
    },
    fd_readdir: (fd, pointer, length, cookie, result) => {
      const directory = directoryOf(fd);
      const entry = get(fd);
      // 読んでいる途中で消されても順番がずれないように、最初に一覧を取っておく
      if (cookie === 0n || !entry.listing) entry.listing = [['.', directory], ['..', directory], ...directory.children];
      let used = 0;
      for (let i = Number(cookie); i < entry.listing.length && used < length; i++) {
        const [name, node] = entry.listing[i];
        const encoded = encoder.encode(name);
        const record = new Uint8Array(24 + encoded.length);
        const data = new DataView(record.buffer);
        data.setBigUint64(0, BigInt(i + 1), true);
        data.setBigUint64(8, BigInt(node.id), true);
        data.setUint32(16, encoded.length, true);
        data.setUint8(20, node.isDir ? TYPE.directory : TYPE.file);
        record.set(encoded, 24);
        // 入りきらない分は途中で切る。続きは cookie で頼まれる
        const part = record.subarray(0, length - used);
        bytesAt(pointer + used, part.length).set(part);
        used += part.length;
      }
      setSize(result, used);
    },

    path_create_directory: (fd, pointer, length) => {
      const { parent, name, node } = resolve(fd, pointer, length);
      if (node) fail(E.EXIST);
      parent.children.set(name, new Directory());
    },
    path_filestat_get: (fd, flags, pointer, length, result) => writeStat(result, existing(fd, pointer, length).node),
    path_filestat_set_times: (fd, flags, pointer, length, atime, mtime, which) => {
      setTimes(existing(fd, pointer, length).node, mtime, which);
    },
    path_open: (fd, lookup, pointer, length, flags, rights, inheriting, fdFlags, result) => {
      const place = resolve(fd, pointer, length);
      let { node } = place;
      if (node && (flags & OPEN.create) && (flags & OPEN.exclusive)) fail(E.EXIST);
      if (!node) {
        if (!(flags & OPEN.create)) fail(E.NOENT);
        if (place.mustBeDir) fail(E.ISDIR);
        node = new MemoryFile();
        place.parent.children.set(place.name, node);
      }
      if (!node.isDir && ((flags & OPEN.directory) || place.mustBeDir)) fail(E.NOTDIR);
      if (node.isDir && (rights & RIGHTS_WRITE) && !(flags & OPEN.directory)) fail(E.ISDIR);
      if ((flags & OPEN.truncate) && !node.isDir) node.resize(0);
      let next = 3;
      while (table.has(next)) next++;
      table.set(next, { node, offset: 0, isAppend: Boolean(fdFlags & APPEND) });
      setSize(result, next);
    },
    path_remove_directory: (fd, pointer, length) => {
      const { parent, name, node } = existing(fd, pointer, length);
      if (!node.isDir) fail(E.NOTDIR);
      if (node.children.size) fail(E.NOTEMPTY);
      if (!parent || !name) fail(E.INVAL);
      parent.children.delete(name);
    },
    path_unlink_file: (fd, pointer, length) => {
      const { parent, name, node } = existing(fd, pointer, length);
      if (node.isDir) fail(E.ISDIR);
      parent.children.delete(name);
    },
    path_rename: (fd, pointer, length, toFd, toPointer, toLength) => {
      const from = existing(fd, pointer, length);
      const to = resolve(toFd, toPointer, toLength);
      if (from.node === to.node) return;
      if (!from.parent || !to.parent || !to.name) fail(E.INVAL);
      if (to.node) {
        if (to.node.isDir !== from.node.isDir) fail(to.node.isDir ? E.ISDIR : E.NOTDIR);
        if (to.node.isDir && to.node.children.size) fail(E.NOTEMPTY);
      }
      const contains = (directory) => directory === to.parent || [...directory.children.values()].some((child) => child.isDir && contains(child));
      if (from.node.isDir && contains(from.node)) fail(E.INVAL);
      from.parent.children.delete(from.name);
      to.parent.children.set(to.name, from.node);
    },
    path_link: () => fail(E.NOTSUP),
    path_symlink: () => fail(E.NOTSUP),
    path_readlink: (fd, pointer, length) => {
      existing(fd, pointer, length);
      fail(E.INVAL); // シンボリックリンクはない
    },

    poll_oneoff: (from, to, count, result) => {
      // 標準入出力とファイルはいつでも読み書きできるので、待つのは時計だけを頼まれたとき
      const events = [];
      let wait = Infinity;
      for (let i = 0; i < count; i++) {
        const at = from + i * 48;
        const userdata = view().getBigUint64(at, true);
        const type = view().getUint8(at + 8);
        if (type !== 0) {
          events.push({ userdata, type });
          continue;
        }
        const timeout = Number(view().getBigUint64(at + 24, true)) / 1e6;
        const isAbsolute = view().getUint16(at + 40, true) & 1;
        const now = view().getUint32(at + 16, true) === 0 ? performance.timeOrigin + performance.now() : performance.now();
        wait = Math.min(wait, isAbsolute ? timeout - now : timeout);
        events.push({ userdata, type, timeout: isAbsolute ? timeout - now : timeout });
      }
      const isReady = events.some(({ type }) => type !== 0);
      if (!isReady) sleep(wait);
      const ready = events.filter(({ type, timeout }) => type !== 0 || (!isReady && timeout <= wait));
      for (const [i, { userdata, type }] of ready.entries()) {
        bytesAt(to + i * 32, 32).fill(0);
        setLong(to + i * 32, userdata);
        view().setUint8(to + i * 32 + 10, type);
        setLong(to + i * 32 + 16, 1);
      }
      setSize(result, ready.length);
    },

    sock_accept: () => fail(E.NOTSUP),
    sock_recv: () => fail(E.NOTSUP),
    sock_send: () => fail(E.NOTSUP),
    sock_shutdown: () => fail(E.NOTSUP),
  };

  const imports = Object.fromEntries(Object.entries(functions).map(([name, call]) => [name, (...values) => {
    try {
      call(...values);
      return 0;
    } catch (error) {
      if (error instanceof WasiError) return error.errno;
      throw error;
    }
  }]));
  const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: imports });
  memory = instance.exports.memory;
  try {
    instance.exports._start();
    return 0;
  } catch (error) {
    if (error instanceof Exit) return error.code;
    throw error;
  }
}

/** このシステムで動かせるプログラムかどうかを、動かす前に確かめる。 */
export async function compileWasi(bytes) {
  const invalid = (message) => new Error(`動かせない .wasm です: ${message}`);
  if (bytes.length > 8 && bytes[4] === 0x0d && bytes[6] === 1) {
    throw invalid('コンポーネント（WASI 0.2）には対応していません。wasm32-wasip1 向けに作ってください');
  }
  let module;
  try {
    module = await WebAssembly.compile(bytes);
  } catch (error) {
    throw invalid(error.message);
  }
  const others = new Set(WebAssembly.Module.imports(module).map((item) => item.module).filter((name) => name !== 'wasi_snapshot_preview1'));
  if (others.has('gojs')) throw invalid('ブラウザ専用のGoです。GOOS=js ではなく GOOS=wasip1 で作ってください');
  if (others.size) throw invalid(`WASIにない機能を使っています（${[...others].join('、')}）`);
  if (!WebAssembly.Module.exports(module).some(({ name }) => name === '_start')) {
    throw invalid('プログラムの入口（_start）がありません。ライブラリではなく、実行するプログラムとして作ってください');
  }
  return module;
}
