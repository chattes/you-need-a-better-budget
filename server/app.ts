import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { currentVersion } from './db/migrations.ts';
import { authGuard } from './middleware/auth.ts';
import { settingsRoutes } from './settings/routes.ts';
import { securityHeaders, staticHandler } from './static.ts';
import { syncRoutes } from './sync/routes.ts';

export interface AppDeps {
  db: DatabaseSync;
  /** Folder with the built app (dist/). */
  distDir: string;
  authRequired: boolean;
}

/** Builds the Hono app without listening on a port. Tests call app.request() directly. */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.use('*', securityHeaders());

  app.onError((err, c) => {
    // Log the error name only: request bodies and key text must never reach logs.
    console.error('Server error:', err.name);
    return c.json({ error: { code: 'internal', message: 'Something went wrong on the server.' } }, 500);
  });

  app.use('/api/*', authGuard(deps.authRequired));

  app.get('/api/health', (c) =>
    c.json({ ok: true, schema_version: currentVersion(deps.db), server_time: new Date().toISOString() }),
  );

  app.get('/api/state', (c) =>
    c.json({
      auth_required: deps.authRequired,
      llm: { configured: false, provider: null, model: null, key_last4: null },
      sample_active: false,
    }),
  );

  app.route('/api/sync', syncRoutes(deps.db));
  app.route('/api/settings', settingsRoutes(deps.db));

  app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'No such API route.' } }, 404));

  app.get('*', staticHandler(deps.distDir));

  return app;
}
