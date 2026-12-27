import { mergeLayers } from './overlay-fs.js';

/**
 * 表示用。各レイヤーのエントリーに、コンテナからの見え方を付けて返す。
 *   visible: 見えている / overridden: 上の層のファイルに隠れている / deleted: 上の層で消されている
 * whiteoutそのものは marker とする。
 *
 * @param layers 下から順の、エントリーの配列。書き込み層は最後に渡す
 */
export function describeLayers(layers) {
  // 同じIDのレイヤーが重なっても区別できるよう、位置を識別子にする
  const merged = mergeLayers(layers.map((entries, index) => ({ id: index, entries })));
  const statusOf = (entry, index) => {
    if (entry.type === 'whiteout') return 'marker';
    const top = merged.get(entry.path);
    if (top?.layer === index) return 'visible';
    return top ? 'overridden' : 'deleted';
  };
  return layers.map((entries, index) => entries
    .map((entry) => ({ ...entry, status: statusOf(entry, index) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1)));
}
