const FILE = '/data/memos.json';

export default {
  async fetch(request, { fs, env }) {
    const { pathname } = new URL(request.url);
    if (pathname === '/greeting') return new Response(env.GREETING);
    if (pathname !== '/memos') return new Response('Not Found\n', { status: 404 });

    const memos = await fs.exists(FILE) ? JSON.parse(await fs.readFile(FILE, 'utf-8')) : [];
    if (request.method === 'POST') {
      memos.push(await request.text());
      await fs.writeFile(FILE, JSON.stringify(memos));
    }
    return Response.json(memos);
  },
};
