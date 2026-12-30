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

const IMPORTS = '/app/node_modules/.imports.json';

/** 画面の中で import 'react' と書けるよう、npm install したものの import map を差し込む。 */
async function addImportMap(html, fs) {
  if (!await fs.exists(IMPORTS)) return html;
  const { imports } = JSON.parse(await fs.readFile(IMPORTS, 'utf-8'));
  const map = JSON.stringify({
    imports: Object.fromEntries(Object.entries(imports).map(([name, file]) => [name, `/node_modules/${file}`])),
  }).replaceAll('<', '\\u003c');
  const tag = `<script type="importmap">${map}</script>`;
  // import map は最初の module より前に要る。doctypeより前に置くと表示が崩れる
  const at = /<head\b[^>]*>|<html\b[^>]*>|<!doctype[^>]*>/gi;
  const last = [...html.matchAll(at)].at(-1);
  const position = last ? last.index + last[0].length : 0;
  return html.slice(0, position) + tag + html.slice(position);
}

const MODULE = /\.(m?[jt]s|[jt]sx)$/;
const javascript = (body) => new Response(body, { headers: { 'content-type': TYPES.js } });

/** import './style.css' や import logo from './logo.svg' と書けるようにする。 */
const importedAsset = (path) => javascript(path.endsWith('.css')
  ? `const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: import.meta.url.split('?')[0] });
await new Promise((resolve) => { link.onload = link.onerror = resolve; document.head.append(link); });`
  : "export default import.meta.url.split('?')[0];");

const isFile = async (fs, path) => await fs.exists(path) && (await fs.stat(path)).type === 'file';

export default {
  async fetch(request, { fs, log, loadPageModule }) {
    const { pathname, search } = new URL(request.url);
    const name = decodeURIComponent(pathname) + (pathname.endsWith('/') ? 'index.html' : '');
    let path = `/app${name}`;
    // Viteなどと同じく、public の中身は直下にあるものとして配る
    if (!await isFile(fs, path)) path = `/app/public${name}`;
    if (!await isFile(fs, path)) return new Response('Not Found\n', { status: 404 });
    if (search === '?import') return importedAsset(path);
    if (MODULE.test(path)) {
      try {
        return javascript(await loadPageModule(path));
      } catch (error) {
        log(error.message);
        return new Response(`${error.message}\n`, { status: 500 });
      }
    }
    const type = TYPES[path.split('.').at(-1).toLowerCase()] ?? 'application/octet-stream';
    const body = path.endsWith('.html')
      ? await addImportMap(await fs.readFile(path, 'utf-8'), fs)
      : await fs.readFile(path);
    return new Response(body, { headers: { 'content-type': type } });
  },
};
