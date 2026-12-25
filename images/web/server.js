import { motdRoutes, serve } from '../lib/routes.js';

export default serve({
  ...motdRoutes,
  'GET /': async (request, { fs }) => new Response(await fs.readFile('/app/index.html'), {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }),
  // コンテナ内のサーバーから、別のコンテナを名前で呼ぶ例
  'GET /user-count': async () => {
    const response = await fetch('/@api/3000/users');
    if (!response.ok) return new Response(await response.text(), { status: 502 });
    return Response.json({ count: (await response.json()).length });
  },
});
