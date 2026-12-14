// /api/summary routes (plan 5.7, 5.8). GET reads the cache only and never calls the AI.
// POST /refresh makes one AI call and streams the text. One refresh at a time. The key never leaves the server.
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { chatToday } from '../chat/tools.ts';
import {
  addDailyUsed,
  addSummaryRefresh,
  dailyUsed,
  dayKey,
  summaryRefreshesUsed,
  type ImportCaps
} from '../import/caps.ts';
import { getLlmConfig, getProviderSettings, KeyUnreadableError } from '../llm/config.ts';
import {
  createProvider,
  ProviderError,
  type ChatProvider,
  type FetchLike,
  type ProviderSettings
} from '../llm/providers.ts';
import { loadSummaryFacts, summaryInputOf } from './input.ts';
import { readSummaryCache, summaryDataHash, writeSummaryCache, SUMMARY_KEY } from './cache.ts';
import { SUMMARY_MAX_TOKENS, SUMMARY_SYSTEM, summaryUserTurn } from './prompt.ts';

const REFRESH_BODY_LIMIT_BYTES = 4 * 1024;

/** Same data as the last good summary: a new refresh is refused until this much time has passed. Changed data is not held back. */
export const SUMMARY_COOLDOWN_MS = 60_000;
/** Summary refreshes per day, counted per AI call started. Keeps the summary from using up the shared daily token cap. */
export const SUMMARY_DAILY_REFRESHES = 20;
/** The end markers that mean the answer finished on its own. Anything else (length, max_tokens, none) is cut short. */
const COMPLETE_STOP_REASONS = new Set(['end_turn', 'stop']);

/** Rough token count from characters (4 characters about 1 token), the same rule as the chat and import code. */
const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

export interface SummaryDeps {
  db: DatabaseSync;
  kek: Buffer;
  now: () => Date;
  caps: ImportCaps;
  /** Network function for the real providers. Tests pass a fake. */
  fetch?: FetchLike;
  /** Replaces the real provider. Tests use the mock or the fake AI server. */
  providerFactory?: (settings: ProviderSettings) => ChatProvider;
}

type ErrorStatus = 400 | 409 | 413 | 429;

function fail(c: Context, status: ErrorStatus, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

// client_date: the browser's local day, YYYY-MM-DD. chatToday checks it.
const RefreshBody = z.strictObject({ client_date: z.string().max(10).optional() });

/** Summary refreshes running in this process. The dashboard summary is one row, so one at a time. */
const running = new Set<string>();

export function summaryRoutes(deps: SummaryDeps): Hono {
  const routes = new Hono();
  const { db } = deps;
  const makeProvider =
    deps.providerFactory ?? ((s: ProviderSettings) => createProvider(s, { fetch: deps.fetch }));

  routes.get('/', (c) => {
    const today = chatToday(c.req.query('client_date'), deps.now());
    const llm = getLlmConfig(db, deps.kek);
    const input = summaryInputOf(loadSummaryFacts(db, today));
    const hash = summaryDataHash(input, llm.provider, llm.model);
    const cached = readSummaryCache(db);
    return c.json({
      text: cached?.text ?? null,
      data_hash: hash,
      model: cached?.model ?? null,
      created_at: cached?.created_at ?? null,
      stale: cached === null || cached.data_hash !== hash,
      ai_configured: llm.configured && llm.usable
    });
  });

  routes.post(
    '/refresh',
    bodyLimit({
      maxSize: REFRESH_BODY_LIMIT_BYTES,
      onError: (c) => fail(c, 413, 'invalid_input', 'Body is too large.')
    }),
    async (c) => {
      const text = await c.req.text();
      let json: unknown = {};
      if (text.trim() !== '') {
        try {
          json = JSON.parse(text);
        } catch {
          return fail(c, 400, 'invalid_input', 'Body must be JSON.');
        }
      }
      const parsed = RefreshBody.safeParse(json);
      if (!parsed.success) return fail(c, 400, 'invalid_input', 'Body can only hold a client_date.');

      let settings: ProviderSettings | null;
      try {
        settings = getProviderSettings(db, deps.kek);
      } catch (err) {
        if (err instanceof KeyUnreadableError) {
          return fail(
            c,
            409,
            'ai_not_configured',
            'Your saved AI key cannot be read. Enter it again in Settings > AI.'
          );
        }
        throw err;
      }
      if (!settings)
        return fail(c, 409, 'ai_not_configured', 'The summary needs an AI key. Add one in Settings > AI.');
      if (running.has(SUMMARY_KEY)) {
        return fail(c, 409, 'conflict', 'A summary is already being written. Wait for it to finish.');
      }

      const now = deps.now();
      if (dailyUsed(db, dayKey(now)) >= deps.caps.dailyTokenCap) {
        return fail(c, 429, 'cap_reached', 'The daily AI limit is reached. Try again tomorrow.');
      }

      const today = chatToday(parsed.data.client_date, now);
      const input = summaryInputOf(loadSummaryFacts(db, today));
      const hash = summaryDataHash(input, settings.provider, settings.model);
      // Same numbers as the last good summary, and that one is fresh: refuse, no AI call.
      const last = readSummaryCache(db);
      const sinceLast = last ? now.getTime() - Date.parse(last.created_at) : Number.NaN;
      if (last && last.data_hash === hash && sinceLast >= 0 && sinceLast < SUMMARY_COOLDOWN_MS) {
        return fail(c, 409, 'too_soon', 'Your summary was just updated. Try again in a minute.');
      }
      if (summaryRefreshesUsed(db, dayKey(now)) >= SUMMARY_DAILY_REFRESHES) {
        return fail(
          c,
          429,
          'cap_reached',
          `You reached today's limit of ${SUMMARY_DAILY_REFRESHES} summary updates. Try again tomorrow.`
        );
      }

      const userTurn = summaryUserTurn(JSON.stringify(input));
      const provider = makeProvider(settings);
      addSummaryRefresh(db, dayKey(now), now);
      running.add(SUMMARY_KEY);

      const reply = streamSSE(c, async (stream) => {
        const abort = new AbortController();
        stream.onAbort(() => abort.abort());
        c.req.raw.signal.addEventListener('abort', () => abort.abort(), { once: true });
        const emit = async (event: string, data: Record<string, unknown>) => {
          try {
            await stream.writeSSE({ event, data: JSON.stringify(data) });
          } catch {
            abort.abort();
          }
        };

        let answer = '';
        let stopReason: string | undefined;
        let usage: { inputTokens: number; outputTokens: number } | null = null;
        try {
          for await (const ev of provider.chat({
            system: SUMMARY_SYSTEM,
            messages: [{ role: 'user', content: userTurn }],
            tools: [],
            stream: true,
            maxTokens: SUMMARY_MAX_TOKENS,
            signal: abort.signal
          })) {
            if (abort.signal.aborted) break;
            if (ev.type === 'text_delta') {
              answer += ev.text;
              await emit('text_delta', { text: ev.text });
            } else if (ev.type === 'done') {
              usage = { inputTokens: ev.inputTokens, outputTokens: ev.outputTokens };
              stopReason = ev.stopReason;
            }
          }
          if (abort.signal.aborted) return; // The browser left. A partial text is not saved.
          const finalText = answer.trim();
          if (finalText === '') {
            await emit('error', {
              code: 'provider_error',
              message: 'The AI sent no summary. Try again.'
            });
            return;
          }
          // Only a finished answer is saved. A cut-off one keeps the old text.
          if (!stopReason || !COMPLETE_STOP_REASONS.has(stopReason)) {
            await emit('error', { code: 'incomplete', message: 'The answer was cut short. Try again.' });
            return;
          }
          const createdAt = deps.now().toISOString();
          writeSummaryCache(db, { text: finalText, data_hash: hash, model: settings.model, created_at: createdAt });
          await emit('done', { data_hash: hash, created_at: createdAt });
        } catch (err) {
          if (err instanceof ProviderError) {
            await emit('error', { code: err.code, message: err.message });
          } else {
            // Log the error name only. Fixed text goes to the browser.
            console.error('Summary refresh failed:', err instanceof Error ? err.name : 'unknown');
            await emit('error', {
              code: 'provider_error',
              message: 'The summary stopped unexpectedly. Try again.'
            });
          }
        } finally {
          // Count the call even when it failed or stopped. The provider sends usage only at the end, so estimate then.
          const inTokens = usage ? usage.inputTokens : estimateTokens(SUMMARY_SYSTEM.length + userTurn.length);
          const outTokens = usage ? usage.outputTokens : estimateTokens(answer.length);
          addDailyUsed(db, dayKey(now), inTokens + outTokens, now);
          running.delete(SUMMARY_KEY);
        }
      });
      // Stop proxies from holding the stream back (same headers as the chat stream).
      reply.headers.set('X-Accel-Buffering', 'no');
      reply.headers.set('Cache-Control', 'no-cache, no-transform');
      return reply;
    }
  );

  return routes;
}
