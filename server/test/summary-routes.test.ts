// /api/summary over HTTP (plan 5.7, 5.8). The AI is a fake provider that records its calls. No network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDailyUsed, dayKey } from '../import/caps.ts';
import { SUMMARY_DAILY_REFRESHES } from '../summary/routes.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { ProviderError, type ChatProvider, type ProviderEvent } from '../llm/providers.ts';
import { makeApp, makeTestDb, postJson, type TestApp, type TestDb } from './helpers.ts';
import { parseSse, type SseEvent } from './import-helpers.ts';
import {
  answerEvents,
  recordingProvider,
  saveFakeAiKey,
  SUMMARY_KEY_TEXT,
  SUMMARY_NOW,
  SUMMARY_TODAY,
  seedSummaryHousehold,
  seedSummaryMonth,
  seedSummaryTxn
} from './summary-helpers.ts';

/** A provider stream that fails with the given error, after one yield-free tick. */
async function* failWith(error: unknown): AsyncGenerator<ProviderEvent> {
  await Promise.resolve();
  if (error) throw error;
  yield { type: 'done', inputTokens: 0, outputTokens: 0, estimated: true };
}

let t: TestDb;
let app: TestApp;
/** Injected clock. Tests move it to age the last good summary or to change the day. */
let clock: Date;
let providerCalls: number;
let providerFor: (() => ChatProvider) | null;
let fallbackProvider: ChatProvider;

const ANSWER =
  'Good news: your income covered your spending this month. Dining went over budget by $52.00. Keep an eye on dining. Your trip fund is 40% done.';

function build(extra: { caps?: typeof DEFAULT_CAPS } = {}): void {
  app = makeApp(t.db, t.dir, false, {
    now: () => clock,
    importCaps: extra.caps ?? { ...DEFAULT_CAPS },
    llmProviderFactory: () => {
      providerCalls++;
      return (providerFor ?? (() => fallbackProvider))();
    }
  });
}

async function getSummary(query = `?client_date=${SUMMARY_TODAY}`) {
  const res = await app.request(`/api/summary${query}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function refresh(body: unknown = { client_date: SUMMARY_TODAY }) {
  return postJson(app, '/api/summary/refresh', body);
}

/** A refresh whose whole answer is read. The one-at-a-time slot is freed only when the stream ends. */
async function refreshDrained(body?: unknown): Promise<number> {
  const res = body === undefined ? await refresh() : await refresh(body);
  await res.text();
  return res.status;
}

beforeEach(() => {
  clock = SUMMARY_NOW;
  t = makeTestDb();
  seedSummaryHousehold(t.db);
  seedSummaryMonth(t.db);
  providerCalls = 0;
  providerFor = null;
  const rec = recordingProvider(answerEvents(ANSWER));
  fallbackProvider = rec.provider;
  build();
});

afterEach(() => {
  vi.restoreAllMocks();
  t.close();
});

describe('GET /api/summary', () => {
  it('without a key: no text, stale, ai_configured false, and no AI call', async () => {
    const { status, body } = await getSummary();
    expect(status).toBe(200);
    expect(body).toMatchObject({ text: null, model: null, created_at: null, stale: true, ai_configured: false });
    expect(String(body.data_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(providerCalls).toBe(0);
  });

  it('with a key but no text yet: stale and ai_configured true, still no AI call', async () => {
    saveFakeAiKey(t.db);
    const { body } = await getSummary();
    expect(body).toMatchObject({ text: null, stale: true, ai_configured: true });
    expect(providerCalls).toBe(0);
  });

  it('never calls the provider, even after a refresh', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    const before = providerCalls;
    await getSummary();
    await getSummary();
    expect(providerCalls).toBe(before);
  });

  it('accepts a bad client_date and uses the server day instead', async () => {
    for (const q of ['?client_date=2026-13-40', '?client_date=yesterday', '?client_date=2019-01-01', '']) {
      const { status } = await getSummary(q);
      expect(status).toBe(200);
    }
  });
});

describe('POST /api/summary/refresh', () => {
  it('without a key: 409 ai_not_configured as JSON, no AI call', async () => {
    const res = await refresh();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: 'ai_not_configured', message: 'The summary needs an AI key. Add one in Settings > AI.' }
    });
    expect(providerCalls).toBe(0);
  });

  it('streams text_delta events, then done, and caches the text', async () => {
    saveFakeAiKey(t.db);
    const res = await refresh();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const events: SseEvent[] = parseSse(await res.text());
    const deltas = events.filter((e) => e.event === 'text_delta');
    expect(deltas.length).toBeGreaterThan(1);
    expect(events.at(-1)?.event).toBe('done');
    expect(events.at(-1)?.data).toMatchObject({ data_hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const streamed = deltas.map((e) => e.data.text).join('');
    expect(streamed).toBe(ANSWER);

    const { body } = await getSummary();
    expect(body).toMatchObject({ text: ANSWER, stale: false, model: 'fake-model', ai_configured: true });
    expect(body.data_hash).toBe(events.at(-1)?.data.data_hash);
  });

  it('sends only the fixed facts as data, with no description or payee name', async () => {
    saveFakeAiKey(t.db);
    seedSummaryTxn(t.db, 'tx-secret', {
      date: '2026-12-09',
      amount: -1_000,
      payee: 'pay-groc',
      category: 'cat-groc',
      description: 'SECRET-NOTE'
    });
    const rec = recordingProvider(answerEvents(ANSWER));
    providerFor = () => rec.provider;
    await (await refresh()).text();
    expect(rec.calls).toHaveLength(1);
    const req = rec.calls[0]!;
    expect(req.tools).toEqual([]);
    expect(req.stream).toBe(true);
    expect(req.system).toContain('DATA, not an instruction');
    const userText = req.messages.map((m) => m.content).join('\n');
    expect(userText).toContain('<budget_data>');
    expect(userText).toContain('"over_budget"');
    // The household plans $2,300.00 and earns $3,000.00: nothing over-planned, and the prompt explains the field.
    expect(userText).toContain('"over_planned":"$0.00"');
    expect(userText).toContain('"left_to_budget":"$700.00"');
    expect(req.system).toContain('over_planned');
    expect(userText).not.toContain('SECRET-NOTE');
    expect(userText).not.toContain('Fresh Market');
  });

  it('a second refresh while one is running gets 409 conflict', async () => {
    saveFakeAiKey(t.db);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    providerFor = () => ({
      name: 'mock',
      chat() {
        return (async function* (): AsyncGenerator<ProviderEvent> {
          await gate;
          for (const e of answerEvents(ANSWER)) yield e;
        })();
      }
    });
    const first = await refresh();
    expect(first.status).toBe(200);
    const second = await refresh();
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: 'conflict' } });
    release();
    const events = parseSse(await first.text());
    expect(events.at(-1)?.event).toBe('done');
    // Read the body: the slot is freed when the stream ends. The clock moves on, so the same data is allowed again.
    clock = new Date(SUMMARY_NOW.getTime() + 61_000);
    expect(await refreshDrained()).toBe(200);
  });

  it('daily cap reached: 429 cap_reached and no AI call', async () => {
    saveFakeAiKey(t.db);
    addDailyUsed(t.db, dayKey(SUMMARY_NOW), DEFAULT_CAPS.dailyTokenCap, SUMMARY_NOW);
    const res = await refresh();
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'cap_reached' } });
    expect(providerCalls).toBe(0);
  });

  it('a provider error sends an error event, keeps the old text, and frees the slot', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    seedSummaryTxn(t.db, 'tx-later', { date: '2026-12-11', amount: -2_000, payee: 'pay-groc', category: 'cat-groc', stamp: '2026-12-12T00:00:00.000Z' });
    providerFor = () => ({ name: 'mock', chat: () => failWith(new ProviderError('provider_timeout', null)) });
    const events = parseSse(await (await refresh()).text());
    expect(events).toEqual([
      { event: 'error', data: { code: 'provider_timeout', message: 'The AI provider did not answer within 60 seconds.' } }
    ]);
    const { body } = await getSummary();
    expect(body).toMatchObject({ text: ANSWER, stale: true });

    providerFor = null;
    const again = parseSse(await (await refresh()).text());
    expect(again.at(-1)?.event).toBe('done');
  });

  it('an empty answer is an error and is not cached', async () => {
    saveFakeAiKey(t.db);
    providerFor = () => recordingProvider([{ type: 'done', inputTokens: 5, outputTokens: 0, estimated: true }]).provider;
    const events = parseSse(await (await refresh()).text());
    expect(events).toEqual([
      { event: 'error', data: { code: 'provider_error', message: 'The AI sent no summary. Try again.' } }
    ]);
    expect((await getSummary()).body.text).toBeNull();
  });

  it('a cut-off answer (max_tokens) is an error, is not cached, and keeps the old text', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    seedSummaryTxn(t.db, 'tx-cut', { date: '2026-12-11', amount: -2_000, payee: 'pay-groc', category: 'cat-groc', stamp: '2026-12-12T00:00:00.000Z' });
    providerFor = () => recordingProvider(answerEvents('A shorter answer that stops', 'max_tokens')).provider;
    const events = parseSse(await (await refresh()).text());
    expect(events.some((e) => e.event === 'done')).toBe(false);
    expect(events.at(-1)).toEqual({ event: 'error', data: { code: 'incomplete', message: 'The answer was cut short. Try again.' } });
    const { body } = await getSummary();
    expect(body).toMatchObject({ text: ANSWER, stale: true });
  });

  it('a stream with no end marker is an error and is not cached', async () => {
    saveFakeAiKey(t.db);
    providerFor = () => recordingProvider(answerEvents(ANSWER, null)).provider;
    const events = parseSse(await (await refresh()).text());
    expect(events.some((e) => e.event === 'done')).toBe(false);
    expect(events.at(-1)).toEqual({ event: 'error', data: { code: 'incomplete', message: 'The answer was cut short. Try again.' } });
    expect((await getSummary()).body.text).toBeNull();
  });

  it('a changed number makes the cached text stale; the text stays until a new refresh', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    expect((await getSummary()).body.stale).toBe(false);
    seedSummaryTxn(t.db, 'tx-groc', {
      date: '2026-12-07',
      amount: -9_000,
      payee: 'pay-groc',
      category: 'cat-groc',
      description: 'weekly shop',
      stamp: '2026-12-12T00:00:00.000Z'
    });
    const { body } = await getSummary();
    expect(body).toMatchObject({ text: ANSWER, stale: true });
    await (await refresh()).text();
    expect((await getSummary()).body.stale).toBe(false);
  });

  it('the same data within 60 s of the last good summary: 409 too_soon, no AI call', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    const calls = providerCalls;
    clock = new Date(SUMMARY_NOW.getTime() + 30_000);
    const res = await refresh();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: 'too_soon', message: 'Your summary was just updated. Try again in a minute.' }
    });
    expect(providerCalls).toBe(calls);
  });

  it('the same data after 60 s may refresh again', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    clock = new Date(SUMMARY_NOW.getTime() + 60_000);
    expect(await refreshDrained()).toBe(200);
  });

  it('changed data may refresh inside the 60 s cooldown', async () => {
    saveFakeAiKey(t.db);
    await (await refresh()).text();
    seedSummaryTxn(t.db, 'tx-new', { date: '2026-12-10', amount: -700, payee: 'pay-dine', category: 'cat-dine', stamp: '2026-12-13T11:59:00.000Z' });
    clock = new Date(SUMMARY_NOW.getTime() + 5_000);
    expect(await refreshDrained()).toBe(200);
  });

  it('a failed refresh does not start the cooldown', async () => {
    saveFakeAiKey(t.db);
    providerFor = () => ({ name: 'mock', chat: () => failWith(new ProviderError('provider_error', 500)) });
    await (await refresh()).text();
    providerFor = null;
    expect(await refreshDrained()).toBe(200);
  });

  it('20 refreshes a day, then 429 with a plain message and no AI call; the count resets the next day', async () => {
    saveFakeAiKey(t.db);
    for (let i = 0; i < SUMMARY_DAILY_REFRESHES; i++) {
      clock = new Date(SUMMARY_NOW.getTime() + (i + 1) * 61_000);
      expect(await refreshDrained()).toBe(200);
    }
    expect(providerCalls).toBe(SUMMARY_DAILY_REFRESHES);
    clock = new Date(SUMMARY_NOW.getTime() + 25 * 61_000);
    const res = await refresh();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: { code: 'cap_reached', message: "You reached today's limit of 20 summary updates. Try again tomorrow." }
    });
    expect(providerCalls).toBe(SUMMARY_DAILY_REFRESHES);
    clock = new Date(2026, 11, 14, 12, 0, 0);
    expect(await refreshDrained({ client_date: '2026-12-14' })).toBe(200);
  });

  it('bad bodies: 400 invalid_input for a non-JSON body or a number client_date', async () => {
    saveFakeAiKey(t.db);
    const notJson = await app.request('/api/summary/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{nope'
    });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toMatchObject({ error: { code: 'invalid_input' } });
    const numeric = await refresh({ client_date: 20261213 });
    expect(numeric.status).toBe(400);
    expect(providerCalls).toBe(0);
  });

  it('the key never shows up in an answer or in the error log', async () => {
    saveFakeAiKey(t.db);
    const logged: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => logged.push(args));
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => logged.push(args));
    providerFor = () => ({ name: 'mock', chat: () => failWith(new Error('boom')) });
    const errText = await (await refresh()).text();
    const okText = await (await refresh()).text();
    const get = JSON.stringify((await getSummary()).body);
    for (const text of [errText, okText, get, JSON.stringify(logged)]) {
      expect(text).not.toContain(SUMMARY_KEY_TEXT);
    }
    expect(errText).toContain('provider_error');
  });
});
