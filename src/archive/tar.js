import { ContainerError } from '../core/errors.js';

const BLOCK = 512;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const broken = (reason) => new ContainerError('EARCHIVE', `ファイルが壊れています（${reason}）`);

const padding = (size) => (BLOCK - (size % BLOCK)) % BLOCK;

function header({ name, size, mtime = 0, type }) {
  const block = new Uint8Array(BLOCK);
  const put = (offset, text) => block.set(encoder.encode(text), offset);
  const octal = (offset, length, value) => put(offset, value.toString(8).padStart(length - 1, '0'));
  put(0, name);
  octal(100, 8, type === '5' ? 0o755 : 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, Math.floor(mtime / 1000));
  put(148, '        '); // 検査の値は、この欄を空白とみなして計算する
  put(156, type);
  put(257, 'ustar\x0000');
  octal(148, 7, block.reduce((sum, byte) => sum + byte, 0));
  return block;
}

/** 長い名前や日本語の名前は、前に置く拡張ヘッダー（pax）に書く。 */
function paxRecord(key, value) {
  const rest = encoder.encode(` ${key}=${value}\n`).length;
  let length = rest;
  while (length !== rest + String(length).length) length = rest + String(length).length;
  return encoder.encode(`${length} ${key}=${value}\n`);
}

/**
 * @param entries [{ name, body?, mtime?（ミリ秒） }]。body がなければディレクトリ
 * @returns {Uint8Array}
 */
export function writeTar(entries) {
  const parts = [];
  const add = (head, body = new Uint8Array()) => {
    parts.push(header({ ...head, size: body.length }), body, new Uint8Array(padding(body.length)));
  };
  for (const { name, body, mtime } of entries) {
    const path = body ? name : `${name}/`;
    const isPlain = /^[\x20-\x7e]{1,100}$/.test(path);
    if (!isPlain) add({ name: 'pax', type: 'x', mtime }, paxRecord('path', path));
    add({ name: isPlain ? path : 'long-name', type: body ? '0' : '5', mtime }, body);
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const tar = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    tar.set(part, offset);
    offset += part.length;
  }
  return tar;
}

function readPax(body) {
  const records = {};
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(0x20, at);
    const length = Number(decoder.decode(body.subarray(at, space)));
    if (space < 0 || !(length > 0)) throw broken('拡張ヘッダー');
    const [key, value] = decoder.decode(body.subarray(space + 1, at + length - 1)).split(/=(.*)/s);
    records[key] = value;
    at += length;
  }
  return records;
}

/** @returns {{ name: string, type: 'file' | 'dir' | 'other', mtime: number, body: Uint8Array }[]} */
export function readTar(bytes) {
  const entries = [];
  let extended = {};
  for (let at = 0; ;) {
    const block = bytes.subarray(at, at + BLOCK);
    if (block.length < BLOCK) throw broken('途中で切れています');
    if (block.every((byte) => byte === 0)) return entries;
    const text = (offset, length) => decoder.decode(block.subarray(offset, offset + length)).split('\0')[0];
    const octal = (offset, length) => parseInt(text(offset, length).trim() || '0', 8);
    const sum = block.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 0x20 : byte), 0);
    if (octal(148, 8) !== sum) throw broken('見出しの検査の値が合いません');

    const type = text(156, 1) || '0';
    const size = Number(extended.size ?? octal(124, 12));
    const body = bytes.subarray(at + BLOCK, at + BLOCK + size);
    if (!(size >= 0) || body.length < size) throw broken('途中で切れています');
    at += BLOCK + size + padding(size);

    if (type === 'x') extended = { ...extended, ...readPax(body) };
    else if (type === 'L') extended.path = decoder.decode(body).replace(/\0+$/, ''); // GNU tarの長い名前
    else if (type !== 'g') {
      const prefix = text(257, 6) === 'ustar' ? text(345, 155) : '';
      entries.push({
        name: extended.path ?? (prefix ? `${prefix}/` : '') + text(0, 100),
        type: { 0: 'file', 5: 'dir' }[type] ?? 'other',
        mtime: octal(136, 12) * 1000,
        body,
      });
      extended = {};
    }
  }
}
