import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeLayers } from '../src/core/layer-view.js';

const file = (path) => ({ path, type: 'file' });
const statuses = (layers) => describeLayers(layers)
  .map((entries) => entries.map(({ path, status }) => [path, status]));

test('上書き、削除、印を区別する', () => {
  assert.deepEqual(statuses([
    [file('/a'), file('/b'), file('/c')],
    [file('/a'), { path: '/b', type: 'whiteout' }],
  ]), [
    [['/a', 'overridden'], ['/b', 'deleted'], ['/c', 'visible']],
    [['/a', 'visible'], ['/b', 'marker']],
  ]);
});

test('ディレクトリごと消すと、中のファイルも削除扱いになる', () => {
  const base = [{ path: '/d', type: 'dir' }, file('/d/x')];
  assert.deepEqual(statuses([base, [{ path: '/d', type: 'whiteout' }]])[0],
    [['/d', 'deleted'], ['/d/x', 'deleted']]);
  assert.deepEqual(statuses([base, [{ path: '/d', type: 'dir', opaque: true }]])[0],
    [['/d', 'overridden'], ['/d/x', 'deleted']]);
});
