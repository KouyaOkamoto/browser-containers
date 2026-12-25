import { motdRoutes, serve } from '../lib/routes.js';

const FILE = '/data/users.json';

const load = async (fs) => (await fs.exists(FILE) ? JSON.parse(await fs.readFile(FILE, 'utf-8')) : []);

// 読み込みから保存までの間に別のリクエストが割り込まないよう、追加は1件ずつ行う
let queue = Promise.resolve();
function addUser(fs, name) {
  const result = queue.then(async () => {
    const users = await load(fs);
    const user = { id: (users.at(-1)?.id ?? 0) + 1, name };
    await fs.mkdir('/data', { recursive: true });
    await fs.writeFile(FILE, JSON.stringify([...users, user]));
    return user;
  });
  queue = result.catch(() => {});
  return result;
}

export default serve({
  ...motdRoutes,
  'GET /users': async (request, { fs }) => Response.json(await load(fs)),
  'POST /users': async (request, { fs, log }) => {
    const { name } = await request.json();
    if (!name) return Response.json({ error: 'name がありません' }, { status: 400 });
    const user = await addUser(fs, name);
    log(`ユーザーを追加: ${name}`);
    return Response.json(user, { status: 201 });
  },
});
