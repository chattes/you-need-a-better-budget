// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError, type Fetcher } from '$lib/storage/api';
import { SseParser, streamSse } from '$lib/api/sse';

/** Builds a Response whose body is sent in the given chunks (strings), so event boundaries can fall anywhere. */
function streamOf(chunks: string[], status = 200): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

async function collect(gen: AsyncGenerator<{ event: string; data: string }>): Promise<Array<{ event: string; data: string }>> {
  const out: Array<{ event: string; data: string }> = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('SseParser', () => {
  it('reads one event with its event name and data', () => {
    const p = new SseParser();
    expect(p.push('event: progress\ndata: {"done":1}\n\n')).toEqual([{ event: 'progress', data: '{"done":1}' }]);
  });

  it('joins an event that is split across chunks, even inside a field name', () => {
    const p = new SseParser();
    expect(p.push('ev')).toEqual([]);
    expect(p.push('ent: batch_do')).toEqual([]);
    expect(p.push('ne\ndata: {"ready":2}')).toEqual([]);
    expect(p.push('\n')).toEqual([]);
    expect(p.push('\n')).toEqual([{ event: 'batch_done', data: '{"ready":2}' }]);
  });

  it('accepts CRLF line ends, including a CR at the end of one chunk and LF at the start of the next', () => {
    const p = new SseParser();
    const out = [...p.push('event: a\r\ndata: 1\r'), ...p.push('\n\r\nevent: b\r\ndata: 2\r\n\r\n')];
    expect(out).toEqual([
      { event: 'a', data: '1' },
      { event: 'b', data: '2' },
    ]);
  });

  it('accepts bare CR line ends', () => {
    const p = new SseParser();
    expect([...p.push('event: x\rdata: y\r\r'), ...p.finish()]).toEqual([{ event: 'x', data: 'y' }]);
  });

  it('joins multi-line data with a newline', () => {
    const p = new SseParser();
    expect(p.push('data: line one\ndata: line two\n\n')).toEqual([{ event: 'message', data: 'line one\nline two' }]);
  });

  it('ignores comment lines and unknown fields', () => {
    const p = new SseParser();
    expect(p.push(': keep-alive\nid: 7\nretry: 1000\ndata: ok\n\n')).toEqual([{ event: 'message', data: 'ok' }]);
  });

  it('sends nothing for a blank block with no data', () => {
    const p = new SseParser();
    expect(p.push('event: nothing\n\n\n')).toEqual([]);
  });

  it('keeps the value text after the first colon only', () => {
    const p = new SseParser();
    expect(p.push('data: {"a":"b:c"}\n\n')).toEqual([{ event: 'message', data: '{"a":"b:c"}' }]);
  });
});

describe('streamSse', () => {
  it('POSTs JSON and yields each event in order', async () => {
    const fetcher = vi.fn<Fetcher>(async () => streamOf(['event: progress\ndata: {"done":1}\n\n', 'event: batch_done\ndata: {"ready":3}\n\n']));
    const events = await collect(streamSse('/import/batches/x/categorize', { body: {}, fetcher }));
    expect(events).toEqual([
      { event: 'progress', data: '{"done":1}' },
      { event: 'batch_done', data: '{"ready":3}' },
    ]);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe('/api/import/batches/x/categorize');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({});
    expect((init?.headers as Record<string, string>).Accept).toBe('text/event-stream');
  });

  it('throws ApiError with the server code and message on a non-2xx answer', async () => {
    const fetcher: Fetcher = async () =>
      new Response(JSON.stringify({ error: { code: 'cap_reached', message: 'The daily AI limit is reached.' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    const err = await collect(streamSse('/import/batches/x/categorize', { body: {}, fetcher })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, code: 'cap_reached', message: 'The daily AI limit is reached.' });
  });

  it('uses a generic message when a non-2xx body is not the error shape', async () => {
    const fetcher: Fetcher = async () => new Response('<html>', { status: 500 });
    const err = await collect(streamSse('/x', { fetcher })).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 500, code: 'http_error', message: 'Server answered 500.' });
  });

  it('throws NetworkError when the server cannot be reached', async () => {
    const fetcher: Fetcher = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(collect(streamSse('/x', { fetcher }))).rejects.toBeInstanceOf(NetworkError);
  });

  it('stops with an AbortError when the signal aborts mid-stream', async () => {
    const fetcher: Fetcher = async (_url, init) => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('event: progress\ndata: {}\n\n'));
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200 });
    };
    const ac = new AbortController();
    const seen: string[] = [];
    const run = (async () => {
      for await (const ev of streamSse('/x', { fetcher, signal: ac.signal })) {
        seen.push(ev.event);
        ac.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual(['progress']);
  });
});
