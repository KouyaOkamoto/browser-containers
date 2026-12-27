/** 'GET /path' → ハンドラーの表からサーバーを作る。 */
export const serve = (routes) => ({
  async fetch(request, ctx) {
    const { pathname } = new URL(request.url);
    const handler = routes[`${request.method} ${pathname}`];
    return handler ? handler(request, ctx) : new Response('Not Found\n', { status: 404 });
  },
});

/** 全コンテナ共通の /motd。レイヤーの共有と分離を確かめるのに使う。 */
export const motdRoutes = {
  'GET /motd': async (request, { fs }) => (await fs.exists('/etc/motd')
    ? new Response(await fs.readFile('/etc/motd'))
    : new Response('Not Found\n', { status: 404 })),
  'PUT /motd': async (request, { fs }) => {
    await fs.writeFile('/etc/motd', await request.text());
    return new Response(null, { status: 204 });
  },
  'DELETE /motd': async (request, { fs }) => {
    if (!await fs.exists('/etc/motd')) return new Response('Not Found\n', { status: 404 });
    await fs.rm('/etc/motd');
    return new Response(null, { status: 204 });
  },
};
