import { serve } from '../lib/routes.js';

const started = Date.now();

export default serve({
  'GET /': (request, { container, port }) => Response.json({
    container, port, uptimeMs: Date.now() - started,
  }),
});
