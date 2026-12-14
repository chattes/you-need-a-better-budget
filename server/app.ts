import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { currentVersion } from './db/migrations.ts';
import { authGuard } from './middleware/auth.ts';
import { getLlmConfig } from './llm/config.ts';
import { llmRoutes } from './llm/routes.ts';
import type { ChatProvider, FetchLike, ProviderSettings } from './llm/providers.ts';
import { settingsRoutes } from './settings/routes.ts';
import { securityHeaders, staticHandler } from './static.ts';
import { syncRoutes } from './sync/routes.ts';

export interface AppDeps {
  db: DatabaseSync;
  /** Folder with the built app (dist/). */
  distDir: string;
  authRequired: boolean;
  /** Key-encryption key for the AI key (llm/crypto.ts). */
  kek: Buffer;
  /** Clock for stored timestamps. Defaults to the real time. */
  now?: () => Date;
  /** Network function for AI providers. Defaults to the global fetch. Tests pass a fake. */
  llmFetch?: FetchLike;
  /** Replaces the real AI provider. Tests use the mock. */
  llmProviderFactory?: (settings: ProviderSettings) => ChatProvider;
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

  app.get('/api/state', (c) => {
    const llm = getLlmConfig(deps.db);
    return c.json({
      auth_required: deps.authRequired,
      llm: { configured: llm.configured, provider: llm.provider, model: llm.model, key_last4: llm.key_last4 },
      sample_active: false,
    });
  });

  app.route('/api/sync', syncRoutes(deps.db));
  app.route('/api/settings', settingsRoutes(deps.db));
  app.route(
    '/api/llm',
    llmRoutes({
      db: deps.db,
      kek: deps.kek,
      now: deps.now ?? (() => new Date()),
      fetch: deps.llmFetch,
      providerFactory: deps.llmProviderFactory,
    }),
  );

  app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'No such API route.' } }, 404));

  app.get('*', staticHandler(deps.distDir));

  return app;
}
