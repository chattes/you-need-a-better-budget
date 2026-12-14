import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import type { DatabaseSync } from 'node:sqlite';
import {
  deleteLlmConfig,
  getLlmConfig,
  getProviderSettings,
  KEY_UNREADABLE_MESSAGE,
  KeyUnreadableError,
  LlmInputError,
  putLlmConfig,
} from './config.ts';
import {
  createProvider,
  PROVIDER_TIMEOUT_MS,
  ProviderError,
  type ChatProvider,
  type FetchLike,
  type ProviderSettings,
} from './providers.ts';

/** Fixed test prompt for POST /api/llm/test (plan 5.4). */
export const TEST_PROMPT = 'Reply with the word OK.';
const TEST_MAX_TOKENS = 8;
const PUT_BODY_LIMIT_BYTES = 8 * 1024;

export interface LlmDeps {
  db: DatabaseSync;
  /** Key-encryption key (crypto.ts). */
  kek: Buffer;
  /** Clock for updated_at. Tests pass a fixed one. */
  now: () => Date;
  /** Network function for the real providers. Tests pass a fake. */
  fetch?: FetchLike;
  /** Replaces the real provider. Tests use this for the mock. */
  providerFactory?: (settings: ProviderSettings) => ChatProvider;
}

function invalid(c: Context, message: string) {
  return c.json({ error: { code: 'invalid_input', message } }, 400);
}

/**
 * AI key routes (plan 5.4). No request or response body is logged here.
 * Errors answer with fixed text only, so the key cannot reach a response.
 */
export function llmRoutes(deps: LlmDeps): Hono {
  const routes = new Hono();
  const makeProvider = deps.providerFactory ?? ((settings: ProviderSettings) => createProvider(settings, { fetch: deps.fetch }));

  routes.get('/config', (c) => c.json(getLlmConfig(deps.db, deps.kek)));

  routes.put(
    '/config',
    bodyLimit({
      maxSize: PUT_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ error: { code: 'invalid_input', message: 'Body is too large. Limit is 8 KB.' } }, 413),
    }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return invalid(c, 'Body must be JSON.');
      }
      try {
        return c.json(putLlmConfig(deps.db, deps.kek, body, deps.now()));
      } catch (err) {
        if (err instanceof LlmInputError) return invalid(c, err.message);
        throw err;
      }
    },
  );

  routes.delete('/config', (c) => c.json(deleteLlmConfig(deps.db)));

  routes.post('/test', async (c) => {
    let settings: ProviderSettings | null;
    try {
      settings = getProviderSettings(deps.db, deps.kek);
    } catch (err) {
      if (err instanceof KeyUnreadableError) {
        return c.json({ error: { code: 'key_unreadable', message: KEY_UNREADABLE_MESSAGE } }, 409);
      }
      throw err;
    }
    if (!settings) {
      return c.json({ error: { code: 'ai_not_configured', message: 'No AI key is saved yet.' } }, 409);
    }

    const provider = makeProvider(settings);
    const started = performance.now();
    try {
      // The body is drained on purpose: only the call's success or ProviderError matters here.
      for await (const event of provider.chat({
        system: '',
        messages: [{ role: 'user', content: TEST_PROMPT }],
        tools: [],
        stream: false,
        maxTokens: TEST_MAX_TOKENS,
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      })) {
        void event;
      }
    } catch (err) {
      if (err instanceof ProviderError) {
        return c.json({ error: { code: err.code, message: err.message } }, 502);
      }
      throw err;
    }
    return c.json({ ok: true, model: settings.model, latency_ms: Math.round(performance.now() - started) });
  });

  return routes;
}
