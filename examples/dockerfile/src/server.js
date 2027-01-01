import { Hono } from 'hono';

const app = new Hono();
app.get('/', (c) => c.text(`${process.env.GREETING}\n`));

export default app;
