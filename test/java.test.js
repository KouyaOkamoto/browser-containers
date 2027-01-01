import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { languageOf } from '../src/core/language.js';
import { parseCommand } from '../src/dockerfile/build.js';
import { readProject } from '../src/folder/project.js';
import { readRuntime, targetOf } from '../src/java/runtime.js';

test('サーバーのファイルから、Javaだと見分ける', async () => {
  assert.deepEqual(['a.js', 'a.ts', 'a.py', 'A.java', 'A.class'].map((entry) => languageOf(entry).name),
    ['javascript', 'javascript', 'python', 'java', 'java']);
  const files = (entries) => new Map(Object.entries(entries).map(([path, text]) => [path, new File([text], path)]));
  assert.deepEqual(await readProject(files({ 'Main.java': '', 'index.html': '' })), { from: 'java', servers: { 8080: '/app/Main.java' } });
  assert.equal((await readProject(files({ 'container.json': '{"servers":{"80":"src/A.java"}}', 'src/A.java': '' }))).from, 'java');
});

test('CMD の java を読む', () => {
  const parse = (line) => parseCommand(line.split(' ')).file;
  assert.equal(parse('java Main.java'), 'Main.java');
  assert.equal(parse('java com.x.Main'), 'com/x/Main.class');
  assert.equal(parse('java -cp . Main'), 'Main.class');
  for (const line of ['java', 'java -jar app.jar', 'java Main a']) assert.throws(() => parse(line), undefined, line);
});

test('コンテナのパスを、java に渡す名前に直す', () => {
  assert.equal(targetOf('/app/src/Main.java', '/app'), 'src/Main.java');
  assert.equal(targetOf('/app/com/x/Main.class', '/app'), 'com.x.Main');
  assert.equal(targetOf('/Main.class', '/'), 'Main');
});

test('受け取ったイメージの版は、形を確かめてから使う', async () => {
  const read = (text) => readRuntime({ exists: async () => text !== undefined, readFile: async () => text });
  assert.equal(await read(undefined), undefined);
  assert.deepEqual(await read('{"java":"21","cheerpj":"5.1"}'), { java: '21', cheerpj: '5.1' });
  await assert.rejects(read('{"java":"21","cheerpj":"../evil"}'), /版が正しくありません/);
});

const hasJdk = spawnSync('javac', ['-version']).status === 0;
test('HttpClient の呼び出し先を差し替える', { skip: !hasJdk && 'JDKがありません' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bc-java-'));
  const path = (name) => fileURLToPath(new URL(name, import.meta.url));
  const jar = path('../src/java/bridge.jar');
  try {
    execFileSync('javac', ['-encoding', 'UTF-8', '-cp', jar, '-d', directory, path('./fixtures/RedirectCheck.java')], { stdio: 'pipe' });
    const output = execFileSync('java', ['-Dstdout.encoding=UTF-8', '-cp', `${directory}:${jar}`, 'bridge.RedirectCheck'], { stdio: 'pipe' });
    assert.equal(output.toString().trim(), 'bridge.Client ALWAYS 1099511627776 1.5 日本');
  } finally {
    await rm(directory, { recursive: true });
  }
});
