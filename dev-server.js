// 開発用の静的ファイルサーバー。Service Workerは file:// では動かないため、localhostで配信する。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

// エディターの型の補完は、クロスオリジン分離されたページでだけ、ファイルをまたいで動く
const ISOLATED = /^\/(edit\.html$|src\/editor\/|node_modules\/vscode-web\/)/;

// VS Code Web内蔵のTypeScriptは、node_modules の中を、型の自動取得で使う別の保管場所に必ず読み替える。
// 自動取得は切っているので、有効なとき（変数C）だけ読み替えるように直す。vscode-webを更新したら見直すこと。
const TSSERVER = '/node_modules/vscode-web/dist/extensions/typescript-language-features/dist/browser/typescript/tsserver.web.js';
const REMAP = 'const e=(0,I.looksLikeNodeModules)(A)&&!A.startsWith("/vscode-global-typings/")';

function patchTsServer(body) {
  const source = body.toString();
  if (source.split(REMAP).length !== 2) {
    console.error('vscode-webの中身が想定と違うため、パッケージの型の補完は動きません（dev-server.js の REMAP）');
    return body;
  }
  return source.replace(REMAP, () => REMAP.replace('const e=', 'const e=C&&'));
}

export function startServer(port = 0) {
  const server = createServer(async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://localhost');
      const relative = decodeURIComponent(pathname.endsWith('/') ? `${pathname}index.html` : pathname);
      const file = join(ROOT, relative);
      if (!file.startsWith(ROOT) || file.slice(ROOT.length).split(sep).some((p) => p.startsWith('.'))) {
        throw new Error('forbidden');
      }
      const content = await readFile(file);
      const body = relative === TSSERVER ? patchTsServer(content) : content;
      response.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        ...(ISOLATED.test(relative) && {
          'cross-origin-opener-policy': 'same-origin',
          'cross-origin-embedder-policy': 'require-corp',
          // VS Code内蔵の機能が、依存パッケージの名前などを外部に送るのを防ぐ。型定義の取得先だけを許す
          'content-security-policy': "connect-src 'self' data: blob: https://cdn.jsdelivr.net",
        }),
      });
      response.end(body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, 'localhost', () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startServer(Number(process.env.PORT ?? 8000));
  console.log(`http://localhost:${server.address().port}/`);
}
