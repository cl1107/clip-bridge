import { createApp } from './app';
import type { Env } from './types';

// Production Worker entrypoint:
// Strictly uses Cloudflare Access HTTPS JWKS verification and fail-closed config.
// No development login backdoors, mock headers, or unauthenticated fallbacks exist here.
const app = createApp();

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(app.scheduled(env));
  },
} satisfies ExportedHandler<Env>;
