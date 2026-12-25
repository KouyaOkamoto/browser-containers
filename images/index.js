// 試作用のイメージ定義。api と web は同じベースレイヤーを共有する。
const file = (path) => new URL(path, import.meta.url);

export const definitions = [
  {
    ref: 'base',
    files: {
      '/etc/motd': 'ベースレイヤーからこんにちは',
      '/lib/routes.js': file('./base/routes.js'),
    },
  },
  {
    ref: 'api',
    from: 'base',
    files: {
      '/app/users.js': file('./api/users.js'),
      '/app/status.js': file('./api/status.js'),
    },
    servers: { 3000: '/app/users.js', 3001: '/app/status.js' },
  },
  {
    ref: 'web',
    from: 'base',
    files: {
      '/app/server.js': file('./web/server.js'),
      '/app/index.html': file('./web/index.html'),
    },
    servers: { 8080: '/app/server.js' },
  },
];
