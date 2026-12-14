// Review fixes for the chat (phase d2): client day, SSE headers, tokens of stopped rounds,
// one-transaction saves, and the 8-call cap inside one parallel turn. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { inTransaction, saveRows } from '../chat/stream.ts';
import { chatToday } from '../chat/tools.ts';
import { dayKey } from '../import/caps.ts';
import { ProviderError, type ChatProvider, type ChatRequest, type ProviderEvent } from '../llm/providers.ts';
import { makeApp, makeTestDb, postJson, putJson, type TestApp, type TestDb } from './helpers.ts';
import { parseSse, type SseEvent } from './import-helpers.ts';
import {
  CHAT_KEY,
  CHAT_NOW,
  done,
  recordingProvider,
  seedBudget,
  type RecordingProvider
} from './chat-helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const BIG_CAP = 1_000_000;

interface Harness {
  t: TestDb;
  app: TestApp;
}

function harness(now: Date, provider: ChatProvider | null, dailyTokenCap = BIG_CAP): Harness {
  const t = makeTestDb();
  seedBudget(t.db);
  const app = makeApp(t.db, DIST, false, {
    now: () => now,
    importCaps: { maxInputTokens: 400_000, maxOutputTokens: 60_000, dailyTokenCap },
    ...(provider ? { llmProviderFactory: () => provider } : {})
  });
  return { t, app };
}

async function saveKey(app: TestApp): Promise<void> {
  const res = await putJson(app, '/api/llm/config', {
    provider: 'openai_compatible',
    base_url: 'http://127.0.0.1:9911/v1',
    model: 'fake-model',
    api_key: CHAT_KEY
  });
  expect(res.status).toBe(200);
}

async function newThread(app: TestApp): Promise<string> {
  const res = await postJson(app, '/api/chat/threads', {});
  return ((await res.json()) as { id: string }).id;
}

function toolRowsOf(db: DatabaseSync): Array<{ content: string }> {
  return db
    .prepare("SELECT content FROM chat_messages WHERE role = 'tool' ORDER BY created_at, rowid")
    .all()
    .map((r) => ({ content: String(r.content) }));
}

describe('chatToday: the user\'s day, checked against the server clock (FIX 3)', () => {
  // Server clock: 1 April 2026, 00:30 UTC. In Toronto (EDT) that is 8:30 pm on 31 March.
  const serverNow = new Date('2026-04-01T00:30:00Z');

  it('8:30 pm Toronto on 31 March: the browser says 2026-03-31 and it wins over the UTC date', () => {
    expect(chatToday('2026-03-31', serverNow)).toBe('2026-03-31');
  });

  it('the UTC date is used when the browser sends nothing, a bad format, or a date that does not exist', () => {
    expect(chatToday(undefined, serverNow)).toBe('2026-04-01');
    expect(chatToday(null, serverNow)).toBe('2026-04-01');
    expect(chatToday('31/03/2026', serverNow)).toBe('2026-04-01');
    expect(chatToday('2026-02-30', serverNow)).toBe('2026-04-01');
    expect(chatToday('2026-13-01', serverNow)).toBe('2026-04-01');
    expect(chatToday('2026-03-31T20:30', serverNow)).toBe('2026-04-01');
  });

  it('a browser date more than one day away from the server UTC date is refused', () => {
    expect(chatToday('2026-03-29', serverNow)).toBe('2026-04-01');
    expect(chatToday('2026-04-03', serverNow)).toBe('2026-04-01');
  });

  it('one day either side is accepted (late evening and early morning zones)', () => {
    expect(chatToday('2026-04-02', serverNow)).toBe('2026-04-02');
    expect(chatToday('2026-03-31', serverNow)).toBe('2026-03-31');
  });
});

describe('chat route: client_date drives the prompt and the tool dates (FIX 3)', () => {
  let h: Harness;
  afterEach(() => h?.t.close());

  it('the system prompt says the browser day, and goals_progress reports that day as as_of', async () => {
    const rec: RecordingProvider = recordingProvider((_req, call) =>
      call === 0
        ? [{ type: 'tool_call', id: 'g1', name: 'goals_progress', input: {} }, done()]
        : [{ type: 'text_delta', text: 'ok' }, done()]
    );
    h = harness(new Date('2026-04-01T00:30:00Z'), rec.provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    const res = await postJson(h.app, `/api/chat/threads/${id}/messages`, {
      content: 'what goals do I have?',
      client_date: '2026-03-31'
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(rec.requests[0]!.system).toContain('Today is 2026-03-31.');
    expect(rec.requests[0]!.system).not.toContain('Today is 2026-04-01.');
    const rows = toolRowsOf(h.t.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toContain('"as_of":"2026-03-31"');
  });

  it('with no client_date the server UTC date is used (2026-04-01)', async () => {
    const rec: RecordingProvider = recordingProvider(() => [{ type: 'text_delta', text: 'ok' }, done()]);
    h = harness(new Date('2026-04-01T00:30:00Z'), rec.provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    await (await postJson(h.app, `/api/chat/threads/${id}/messages`, { content: 'hi' })).text();
    expect(rec.requests[0]!.system).toContain('Today is 2026-04-01.');
  });

  it('a client_date that is not a date is refused as bad input', async () => {
    h = harness(CHAT_NOW, recordingProvider(() => [done()]).provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    const res = await postJson(h.app, `/api/chat/threads/${id}/messages`, {
      content: 'hi',
      client_date: 'x'.repeat(40)
    });
    expect(res.status).toBe(400);
  });

});

describe('chat SSE headers for proxies (FIX 4, plan R5)', () => {
  let h: Harness;
  afterEach(() => h?.t.close());

  it('the reply stream sends X-Accel-Buffering: no and Cache-Control: no-cache, no-transform', async () => {
    h = harness(CHAT_NOW, recordingProvider(() => [{ type: 'text_delta', text: 'ok' }, done()]).provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    const res = await postJson(h.app, `/api/chat/threads/${id}/messages`, { content: 'hi' });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    await res.text();
  });
});

describe('daily cap counts stopped and failed rounds (FIX 5)', () => {
  let h: Harness;
  afterEach(() => h?.t.close());

  it('a provider that fails after streaming text still moves the daily count (estimated: chars ÷ 4)', async () => {
    // 400 characters of text before the failure = 100 estimated output tokens. The provider sent no usage.
    const failing: ChatProvider = {
      name: 'mock',
      async *chat(): AsyncGenerator<ProviderEvent> {
        yield { type: 'text_delta', text: 'a'.repeat(400) };
        throw new ProviderError('provider_error', 500);
      }
    };
    h = harness(CHAT_NOW, failing);
    await saveKey(h.app);
    const id = await newThread(h.app);
    const res = await postJson(h.app, `/api/chat/threads/${id}/messages`, { content: 'hello' });
    expect(res.status).toBe(200);
    await res.text();
    const row = h.t.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(`ai_usage_${dayKey(CHAT_NOW)}`);
    // Output alone is 100; the input estimate (system prompt, history, tool list) adds to it.
    expect(Number(row?.value)).toBeGreaterThan(100 + 1_000);
  });

  it('a reply the browser stopped counts its provider usage too', async () => {
    h = harness(CHAT_NOW, recordingProvider(() => [{ type: 'text_delta', text: 'ok' }, done()]).provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    await (await postJson(h.app, `/api/chat/threads/${id}/messages`, { content: 'hello' })).text();
    const row = h.t.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(`ai_usage_${dayKey(CHAT_NOW)}`);
    expect(Number(row?.value)).toBe(120);
  });
});

describe('saves are one transaction each (FIX 6)', () => {
  let t: TestDb;
  const now = CHAT_NOW;
  afterEach(() => t.close());

  function makeThread(): string {
    t = makeTestDb();
    t.db
      .prepare(
        'INSERT INTO chat_threads (id, title, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, NULL)'
      )
      .run('th-1', 'New chat', now.toISOString(), now.toISOString());
    return 'th-1';
  }

  function countRows(): number {
    return Number(t.db.prepare('SELECT COUNT(*) AS n FROM chat_messages').get()?.n);
  }

  it('a forced error after the first tool row leaves no tool row and no answer behind', () => {
    const threadId = makeThread();
    saveRows(t.db, [{ id: 'u-1', threadId, role: 'user', content: 'hello', now }]);
    expect(countRows()).toBe(1);
    expect(() =>
      saveRows(t.db, [
        { id: 'tool-1', threadId, role: 'tool', content: '{"ok":true}', now },
        // Same id as the user row: the second insert breaks the primary key.
        { id: 'u-1', threadId, role: 'assistant', content: 'answer', now }
      ])
    ).toThrow();
    expect(countRows()).toBe(1);
    const roles = t.db.prepare('SELECT role FROM chat_messages').all().map((r) => String(r.role));
    expect(roles).toEqual(['user']);
  });

  it('a failed user-turn save keeps the old title as well (title and question go together)', () => {
    const threadId = makeThread();
    saveRows(t.db, [{ id: 'u-1', threadId, role: 'user', content: 'first', now }]);
    expect(() =>
      inTransaction(t.db, () => {
        t.db.prepare('UPDATE chat_threads SET title = ? WHERE id = ?').run('Changed title', threadId);
        // Duplicate primary key: this insert fails after the title update ran.
        t.db
          .prepare(
            'INSERT INTO chat_messages (id, thread_id, role, content, tool_json, created_at) VALUES (?, ?, ?, ?, NULL, ?)'
          )
          .run('u-1', threadId, 'user', 'second', now.toISOString());
      })
    ).toThrow();
    const title = t.db.prepare('SELECT title FROM chat_threads WHERE id = ?').get(threadId);
    expect(String(title?.title)).toBe('New chat');
    expect(countRows()).toBe(1);
  });

  it('a good batch commits every row (the transaction is not left open)', () => {
    const threadId = makeThread();
    const ids = saveRows(t.db, [
      { id: 'u-2', threadId, role: 'user', content: 'q', now },
      { id: 't-2', threadId, role: 'tool', content: '{}', now },
      { id: 'a-2', threadId, role: 'assistant', content: 'a', now }
    ]);
    expect(ids).toEqual(['u-2', 't-2', 'a-2']);
    expect(countRows()).toBe(3);
    expect(t.db.isTransaction).toBe(false);
  });
});

describe('10 tool calls in one assistant turn (FIX 7)', () => {
  let h: Harness;
  afterEach(() => h?.t.close());

  it('only 8 run; the other 2 get an error result; the model is then told to answer with no tools', async () => {
    const calls: ProviderEvent[] = Array.from({ length: 10 }, (_, i) => ({
      type: 'tool_call' as const,
      id: `p${i}`,
      name: 'get_summary',
      input: { month: '2026-12' }
    }));
    const rec: RecordingProvider = recordingProvider((req, call) =>
      call === 0
        ? [...calls, done()]
        : [{ type: 'text_delta', text: 'Answer from 8 results.' }, done()]
    );
    h = harness(CHAT_NOW, rec.provider);
    await saveKey(h.app);
    const id = await newThread(h.app);
    const res = await postJson(h.app, `/api/chat/threads/${id}/messages`, { content: 'many' });
    const events: SseEvent[] = parseSse(await res.text());

    expect(events.filter((e) => e.event === 'tool_call')).toHaveLength(8);
    expect(events.filter((e) => e.event === 'tool_result')).toHaveLength(8);
    expect(toolRowsOf(h.t.db)).toHaveLength(8);

    expect(rec.requests).toHaveLength(2);
    const second: ChatRequest = rec.requests[1]!;
    expect(second.tools).toHaveLength(0);
    expect(second.messages.some((m) => m.content.includes('used all your tool calls'))).toBe(true);
    const toolReplies = second.messages.filter((m) => m.role === 'tool');
    expect(toolReplies).toHaveLength(10);
    expect(toolReplies.slice(-2).every((m) => m.content.includes('tool limit for this question'))).toBe(
      true
    );
    expect(events.at(-1)?.event).toBe('message_done');
  });
});
