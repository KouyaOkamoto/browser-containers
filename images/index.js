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
    ref: 'static',
    from: 'base',
    files: { '/lib/static.js': file('./static/server.js') },
    servers: { 8080: '/lib/static.js' },
  },
  {
    ref: 'python',
    from: 'base',
    files: { '/usr/lib/python/runtime.json': file('./python/runtime.json') },
  },
  {
    ref: 'java',
    from: 'base',
    files: { '/usr/lib/java/runtime.json': file('./java/runtime.json') },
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
