// End to end through createApp with the real openai_compatible provider, pointed at the local fake AI.
// The fake AI runs on 127.0.0.1 on a random port. No real key, no real network.
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { decide, startFakeLlm } from '../../scripts/fake-llm-server.mjs';
import type { FakeLlm } from '../../scripts/fake-llm-server.mjs';
import { makeApp, makeTestDb, postJson, putJson, type TestApp, type TestDb } from './helpers.ts';
import { parseSse } from './import-helpers.ts';
import { CHAT_KEY, CHAT_NOW, seedBudget } from './chat-helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';

describe('fake AI (dev stub) decides plainly', () => {
  it('categorising: returns a JSON array, one row each, first category, expense for negative amounts', () => {
    const payload = {
      categories: [{ id: 'cat-1', name: 'Food', group: '' }],
      rows: [
        { i: 0, amount: -500 },
        { i: 1, amount: 900 }
      ]
    };
    const out = decide({
      messages: [
        { role: 'system', content: 'You categorise bank transactions for a personal budget.' },
        { role: 'user', content: JSON.stringify(payload) }
      ]
    });
    expect(JSON.parse(out.text ?? '[]')).toEqual([
      { i: 0, type: 'expense', category_id: 'cat-1', flags: [], confidence: 0.9 },
      { i: 1, type: 'income', category_id: 'cat-1', flags: [], confidence: 0.9 }
    ]);
  });

  it('chat without a matching word: the plain test reply', () => {
    const out = decide({ messages: [{ role: 'user', content: 'Hello there' }], tools: [] });
    expect(out).toEqual({ text: 'I am a fake AI for tests.' });
  });
});

describe('chat through createApp with the fake AI (openai_compatible, random local port)', () => {
  let fake: FakeLlm;
  let t: TestDb;
  let app: TestApp;

  beforeAll(async () => {
    fake = await startFakeLlm({ port: 0, now: () => CHAT_NOW });
  });

  afterAll(async () => {
    await fake.close();
  });

  beforeEach(async () => {
    t = makeTestDb();
    seedBudget(t.db);
    app = makeApp(t.db, DIST, false, { now: () => CHAT_NOW });
    const res = await putJson(app, '/api/llm/config', {
      provider: 'openai_compatible',
      base_url: fake.baseUrl,
      model: 'fake-model',
      api_key: CHAT_KEY
    });
    expect(res.status).toBe(200);
  });

  afterEach(() => t.close());

  async function ask(text: string) {
    const created = await postJson(app, '/api/chat/threads', {});
    const { id } = (await created.json()) as { id: string };
    const res = await postJson(app, `/api/chat/threads/${id}/messages`, { content: text });
    const body = await res.text();
    return { id, status: res.status, body, events: parseSse(body) };
  }

  it('"How much did I spend this month?": tool call, tool result, a sentence with the display amount, message_done', async () => {
    const { id, status, events, body } = await ask('How much did I spend this month?');
    expect(status).toBe(200);
    const names = events.map((e) => e.event);
    expect(names[0]).toBe('message_start');
    expect(names).toContain('tool_call');
    expect(events.find((e) => e.event === 'tool_call')!.data).toMatchObject({
      name: 'spending_by_category'
    });
    expect(names.indexOf('tool_result')).toBeGreaterThan(names.indexOf('tool_call'));
    expect(names.at(-1)).toBe('message_done');

    const answer = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(answer).toBe('You spent $137.00 from 2026-12-01 to 2026-12-31.');
    expect(body).not.toContain(CHAT_KEY);

    const thread = (await (await app.request(`/api/chat/threads/${id}`)).json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(thread.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(thread.messages[1]!.content).toBe(answer);
  });

  it('"Can I afford $200 for shoes?": the amount is read from the text and the answer quotes the display amounts', async () => {
    const { events } = await ask('Can I afford $200 for shoes?');
    expect(events.find((e) => e.event === 'tool_call')!.data).toMatchObject({
      name: 'can_i_afford',
      input: { amount_cents: 20000 }
    });
    const answer = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(answer).toContain('This costs $200.00.');
    expect(answer).toContain('Remaining is $2,863.00.');
    expect(answer).toContain('You have enough left.');
  });

  it('a question with no matching word gets the plain test reply', async () => {
    const { events } = await ask('Hello there');
    const answer = events
      .filter((e) => e.event === 'text_delta')
      .map((e) => (e.data as { text: string }).text)
      .join('');
    expect(answer).toBe('I am a fake AI for tests.');
    expect(events.some((e) => e.event === 'tool_call')).toBe(false);
  });
});
