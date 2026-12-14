import { Hono } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import { currentVersion } from './db/migrations.ts';
import { authGuard } from './middleware/auth.ts';
import { localGuard } from './middleware/local-guard.ts';
import { getLlmConfig } from './llm/config.ts';
import { llmRoutes } from './llm/routes.ts';
import { importRoutes } from './import/routes.ts';
import { chatRoutes } from './chat/routes.ts';
import { summaryRoutes } from './summary/routes.ts';
import { readCaps, type ImportCaps } from './import/caps.ts';
import { DEFAULT_ROW_LIMITS, type RowLimits } from './import/pipeline.ts';
import type { ChatProvider, FetchLike, ProviderSettings } from './llm/providers.ts';
import { settingsRoutes } from './settings/routes.ts';
import { securityHeaders, staticHandler } from './static.ts';
import { syncRoutes } from './sync/routes.ts';

export interface AppDeps {
  db: DatabaseSync;
  /** Folder with the built app (dist/). */
  distDir: string;
  authRequired: boolean;
  /** Extra host names the Host header may use (ALLOWED_HOSTS). Loopback names are always allowed. */
  allowedHosts?: string[];
  /** Key-encryption key for the AI key (llm/crypto.ts). */
  kek: Buffer;
  /** Clock for stored timestamps. Defaults to the real time. */
  now?: () => Date;
  /** Network function for AI providers. Defaults to the global fetch. Tests pass a fake. */
  llmFetch?: FetchLike;
  /** Replaces the real AI provider. Tests use the mock. */
  llmProviderFactory?: (settings: ProviderSettings) => ChatProvider;
  /** AI token caps for statement import. Defaults to the env values (IMPORT_AI_*, AI_DAILY_TOKEN_CAP). */
  importCaps?: ImportCaps;
  /** Row caps for statement import uploads. Defaults to 50,000 per file and 100,000 per batch. Tests lower them. */
  importLimits?: RowLimits;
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

  app.use('/api/*', localGuard({ allowedHosts: deps.allowedHosts }));
  app.use('/api/*', authGuard(deps.authRequired));

  app.get('/api/health', (c) =>
    c.json({ ok: true, schema_version: currentVersion(deps.db), server_time: new Date().toISOString() }),
  );

  app.get('/api/state', (c) => {
    const llm = getLlmConfig(deps.db, deps.kek);
    return c.json({
      auth_required: deps.authRequired,
      llm: {
        configured: llm.configured,
        provider: llm.provider,
        model: llm.model,
        key_last4: llm.key_last4,
        usable: llm.usable,
      },
      sample_active: false,
    });
  });

  app.route('/api/sync', syncRoutes(deps.db));
  app.route('/api/settings', settingsRoutes(deps.db));
  app.route(
    '/api/import',
    importRoutes({
      db: deps.db,
      kek: deps.kek,
      now: deps.now ?? (() => new Date()),
      caps: deps.importCaps ?? readCaps(),
      limits: deps.importLimits ?? DEFAULT_ROW_LIMITS,
      fetch: deps.llmFetch,
      providerFactory: deps.llmProviderFactory,
    }),
  );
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

  app.route(
    '/api/chat',
    chatRoutes({
      db: deps.db,
      kek: deps.kek,
      now: deps.now ?? (() => new Date()),
      caps: deps.importCaps ?? readCaps(),
      fetch: deps.llmFetch,
      providerFactory: deps.llmProviderFactory,
    }),
  );

  app.route(
    '/api/summary',
    summaryRoutes({
      db: deps.db,
      kek: deps.kek,
      now: deps.now ?? (() => new Date()),
      caps: deps.importCaps ?? readCaps(),
      fetch: deps.llmFetch,
      providerFactory: deps.llmProviderFactory,
    }),
  );

  app.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'No such API route.' } }, 404));

  app.get('*', staticHandler(deps.distDir));

  return app;
}
