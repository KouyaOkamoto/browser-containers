// サーバーが起動し直したら、それを開いている画面を再読み込みする仕組み。
const CHANNEL = 'bc:reload';
let channel;

/** @param restarted ファイルの変更や restart による起動なら true */
export function announceListening({ container, port, restarted }) {
  channel ??= new BroadcastChannel(CHANNEL);
  channel.postMessage({ container, port, restarted });
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

/**
 * コンテナの画面に、合図を受け取るスクリプトを足す。画面でないものはそのまま返す。
 * エラーの画面は、サーバーが動き出したときにも読み直して復帰する。
 */
export async function addReloader(response, { container, port }) {
  const type = response.headers.get('content-type') ?? '';
  const isError = !response.ok;
  const isText = isError && type.startsWith('text/plain');
  if (!(isText || type.startsWith('text/html')) || response.headers.has('content-disposition')) return response;

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  let page = response;
  if (isText) {
    headers.set('content-type', 'text/html; charset=utf-8');
    const text = (await response.text()).replace(/[&<>]/g, (character) => ESCAPES[character]);
    page = new Response(`<!doctype html><meta name="color-scheme" content="light dark"><pre style="white-space:pre-wrap">${text}</pre>`);
  }
  // 末尾に足せば、元のHTMLの構造やdoctypeに影響しない
  const script = `<script>document.currentScript.remove();new BroadcastChannel('${CHANNEL}').onmessage=({data})=>{`
    + `if(data.container===${JSON.stringify(container)}&&data.port===${port}&&${isError ? 'true' : 'data.restarted'})location.reload()}</script>`;
  return new Response(new Blob([await page.arrayBuffer(), script]), { status: response.status, headers });
}
