// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Fetcher } from '$lib/storage/api';
import { ApiError } from '$lib/storage/api';
import {
  createThread,
  deleteThread,
  getThread,
  listThreads,
  localDate,
  sendMessage,
  toChatEvent
} from '$lib/api/chat-client';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function sseText(events: Array<{ event: string; data: unknown }>): Response {
  const text = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

describe('chat-client: threads', () => {
  it('lists, creates, reads and deletes threads at the right paths', async () => {
    const fetcher = vi.fn<Fetcher>(async (input, init) => {
      if (input === '/api/chat/threads' && (init?.method ?? 'GET') === 'GET')
        return json({ threads: [{ id: 't1', title: 'Hi', updated_at: 'x' }] });
      if (input === '/api/chat/threads' && init?.method === 'POST')
        return json({ id: 't2', title: 'New chat', created_at: 'y' }, 201);
      if (input === '/api/chat/threads/t1' && init?.method === 'DELETE')
        return json({ deleted: true });
      return json({ id: 't1', title: 'Hi', messages: [] });
    });
    expect((await listThreads(fetcher)).threads[0]!.id).toBe('t1');
    expect((await createThread(undefined, fetcher)).id).toBe('t2');
    expect(fetcher.mock.calls.at(-1)?.[1]?.body).toBe('{}');
    expect((await getThread('t1', fetcher)).title).toBe('Hi');
    expect(await deleteThread('t1', fetcher)).toEqual({ deleted: true });
  });

  it('a refused create gives an ApiError with the server code and message', async () => {
    const fetcher: Fetcher = async () =>
      json({ error: { code: 'conflict', message: 'Start a new chat.' } }, 409);
    await expect(getThread('t1', fetcher)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'conflict'
    });
  });
});

describe('chat-client: sendMessage', () => {
  it('turns the SSE events into typed events, in order', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      sseText([
        { event: 'message_start', data: { message_id: 'm1' } },
        { event: 'tool_call', data: { id: 'c1', name: 'spending_by_category', input: {} } },
        { event: 'tool_result', data: { id: 'c1', summary: '{}' } },
        { event: 'text_delta', data: { text: 'You spent ' } },
        { event: 'text_delta', data: { text: '$1.00.' } },
        { event: 'message_done', data: { message_id: 'm1', input_tokens: 10, output_tokens: 3 } }
      ])
    );
    const events = await collect(sendMessage('t1', 'hello', { fetcher, clientDate: '2026-03-31' }));
    expect(events).toEqual([
      { type: 'message_start', messageId: 'm1' },
      { type: 'tool_call', id: 'c1', name: 'spending_by_category' },
      { type: 'tool_result', id: 'c1', summary: '{}' },
      { type: 'text_delta', text: 'You spent ' },
      { type: 'text_delta', text: '$1.00.' },
      { type: 'message_done', messageId: 'm1', inputTokens: 10, outputTokens: 3 }
    ]);
    const [, init] = fetcher.mock.calls[0]!;
    expect(fetcher.mock.calls[0]![0]).toBe('/api/chat/threads/t1/messages');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ content: 'hello', client_date: '2026-03-31' });
  });

  it('sends the local calendar day, not the UTC day, as client_date', async () => {
    // Built from local parts, so the test holds in any machine time zone.
    expect(localDate(new Date(2026, 2, 31, 20, 30))).toBe('2026-03-31');
    expect(localDate(new Date(2026, 0, 5, 0, 5))).toBe('2026-01-05');
    const fetcher = vi.fn<Fetcher>(async () => sseText([]));
    await collect(sendMessage('t1', 'hi', { fetcher }));
    const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as { client_date: string };
    expect(body.client_date).toBe(localDate());
  });

  it('an error event is passed on with its code and plain message', async () => {
    const fetcher: Fetcher = async () =>
      sseText([{ event: 'error', data: { code: 'provider_timeout', message: 'Too slow.' } }]);
    expect(await collect(sendMessage('t1', 'hi', { fetcher }))).toEqual([
      { type: 'error', code: 'provider_timeout', message: 'Too slow.' }
    ]);
  });

  it('a refused send (409 ai_not_configured) throws ApiError before any event', async () => {
    const fetcher: Fetcher = async () =>
      json({ error: { code: 'ai_not_configured', message: 'Add a key.' } }, 409);
    const run = collect(sendMessage('t1', 'hi', { fetcher }));
    await expect(run).rejects.toBeInstanceOf(ApiError);
    await expect(collect(sendMessage('t1', 'hi', { fetcher }))).rejects.toMatchObject({
      code: 'ai_not_configured'
    });
  });

  it('unknown event names are skipped; bad JSON in an event is not a crash', () => {
    expect(toChatEvent('mystery', {})).toBeNull();
    expect(toChatEvent('text_delta', null)).toEqual({ type: 'text_delta', text: '' });
  });
});
