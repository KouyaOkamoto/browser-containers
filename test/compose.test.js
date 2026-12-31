import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCompose, readName } from '../src/compose/config.js';

test('compose.yaml を読み、依存される順に並べる', async () => {
  const { services, ownVolumes, ignored } = await parseCompose(`
name: demo
x-env: &env { A: 1, B: "x=y" }
services:
  web:
    build: { context: ./front/web/ }
    ports: ["8080:80"]
    depends_on: { api: { condition: service_started } }
  api:
    image: api
    environment: { <<: *env, C: true, D: 2020-01-01, E: a$$b }
    volumes: ["data:/data", "log:/log:ro", "shared:/s"]
  root:
    build: .
    environment: ["A=1=2", "B="]
volumes:
  data:
  log: { name: my-log }
  shared: { external: true }
`, 'p');
  assert.deepEqual(services, [
    { service: 'api', image: 'api', env: { A: '1', B: 'x=y', C: 'true', D: '2020-01-01', E: 'a$b' }, volumes: ['p_data:/data', 'my-log:/log:ro', 'shared:/s'], dependsOn: [] },
    { service: 'web', build: ['front', 'web'], env: {}, volumes: [], dependsOn: ['api'] },
    { service: 'root', build: [], env: { A: '1=2', B: '' }, volumes: [], dependsOn: [] },
  ]);
  assert.deepEqual([ownVolumes, ignored], [['p_data', 'my-log'], ['ports']]);
  assert.equal(await readName('name: My App'), 'My App');
  assert.equal(await readName('services: {}'), undefined);
});

test('compose.yaml の誤りと、対応していない書き方を伝える', async () => {
  const service = (body, rest = '') => `services:\n  a: { ${body} }\n${rest}`;
  for (const [text, pattern] of [
    ['', /services/], ['services: {}', /services/], ['services:\n  a:\n   b: 1\n  c: [', /\d行目/],
    [service(''), /どちらか1つ/], [service('build: ., image: x'), /どちらか1つ/],
    [service('build: ../x'), /このフォルダーの中/], [service('build: { context: ., dockerfile: D }'), /dockerfile/],
    [service('image: x, command: ls'), /a: command/], [service('image: x', 'secrets: {}'), /secrets/],
    [service('image: x, volumes: ["./src:/app"]'), /build: /], [service('image: x, volumes: ["v:/x"]'), /一番下/],
    [service('image: x, volumes: ["v:/"]', 'volumes: { v: }'), /\/ には/],
    [service('image: x, environment: { A: "${B}" }'), /\$/], [service('image: x, environment: [A]'), /名前=値/],
    [service('image: x, depends_on: [b]'), /b がありません/], [service('image: x, depends_on: [a]'), /循環/],
    ['services:\n  A: { image: x }', /英小文字/],
  ]) await assert.rejects(parseCompose(text, 'p'), (error) => error.code === 'ECOMPOSE' && pattern.test(error.message), text);
});
