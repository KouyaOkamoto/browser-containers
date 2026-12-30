// /app の中身をそのまま配信する。
const TYPES = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  wasm: 'application/wasm',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
};

export default {
  async fetch(request, { fs }) {
    let path = `/app${decodeURIComponent(new URL(request.url).pathname)}`;
    if (path.endsWith('/')) path += 'index.html';
    if (!await fs.exists(path) || (await fs.stat(path)).type === 'dir') {
      return new Response('Not Found\n', { status: 404 });
    }
    const type = TYPES[path.split('.').at(-1).toLowerCase()] ?? 'application/octet-stream';
    return new Response(await fs.readFile(path), { headers: { 'content-type': type } });
  },
};
