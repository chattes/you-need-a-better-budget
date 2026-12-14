// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { Fetcher } from '$lib/storage/api';
import {
  approve,
  categorize,
  commit,
  createBatch,
  deleteBatch,
  getRows,
  patchRow,
  type CategorizeProgress,
} from '$lib/api/import-client';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sse(events: Array<{ event: string; data: unknown }>): Response {
  const text = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function fileOf(name: string, text: string): File {
  return new File([text], name, { type: 'text/csv' });
}

describe('createBatch', () => {
  it('sends the files as multipart FormData and does not set a content type itself', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      json({ id: 'b1', status: 'parsed', files: [], ai: { input_tokens: 0, output_tokens: 0 } }, 201),
    );
    const res = await createBatch([fileOf('jan.csv', 'a,b'), fileOf('feb.ofx', 'x')], 'acc-1', fetcher);
    expect(res.id).toBe('b1');

    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe('/api/import/batches');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    const names = form.getAll('files').map((f) => (f as File).name);
    expect(names).toEqual(['jan.csv', 'feb.ofx']);
    expect(form.get('default_account_id')).toBe('acc-1');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('content-type');
  });

  it('leaves out default_account_id when none is chosen', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ id: 'b2', status: 'parsed', files: [], ai: { input_tokens: 0, output_tokens: 0 } }, 201));
    await createBatch([fileOf('a.csv', 'x')], null, fetcher);
    const form = fetcher.mock.calls[0]?.[1]?.body as FormData;
    expect(form.has('default_account_id')).toBe(false);
  });

  it('maps the server error message into ApiError', async () => {
    const fetcher: Fetcher = async () => json({ error: { code: 'invalid_input', message: 'Choose at least one file.' } }, 400);
    await expect(createBatch([], null, fetcher)).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'invalid_input',
      message: 'Choose at least one file.',
    });
  });
});

describe('categorize (SSE)', () => {
  it('calls progress then done, in the order the server sends them', async () => {
    const fetcher: Fetcher = async () =>
      sse([
        { event: 'progress', data: { stage: 'rules', done: 3, total: 10, tokens_used: 0 } },
        { event: 'progress', data: { stage: 'ai', done: 40, total: 50, tokens_used: 1200 } },
        { event: 'batch_done', data: { ready: 40, needs_review: 10, ai: { input_tokens: 1200, output_tokens: 90 }, cap_reached: false } },
      ]);
    const seen: string[] = [];
    const progress: CategorizeProgress[] = [];
    await categorize('b1', {
      fetcher,
      onProgress: (p) => {
        seen.push('progress');
        progress.push(p);
      },
      onDone: (d) => seen.push(`done:${d.ready}`),
    });
    expect(seen).toEqual(['progress', 'progress', 'done:40']);
    expect(progress[1]).toEqual({ stage: 'ai', done: 40, total: 50, tokens_used: 1200 });
  });

  it('calls onError with the code and message the server sent inside the stream', async () => {
    const fetcher: Fetcher = async () => sse([{ event: 'error', data: { code: 'provider_timeout', message: 'The AI took too long.' } }]);
    const onError = vi.fn();
    await categorize('b1', { fetcher, onError });
    expect(onError).toHaveBeenCalledWith({ code: 'provider_timeout', message: 'The AI took too long.' });
  });

  it('throws ApiError before any event when the server refuses (429 cap_reached)', async () => {
    const fetcher: Fetcher = async () =>
      json({ error: { code: 'cap_reached', message: 'The daily AI limit is reached. Rules still work. Try again tomorrow.' } }, 429);
    await expect(categorize('b1', { fetcher })).rejects.toMatchObject({ status: 429, code: 'cap_reached' });
  });
});

describe('row calls', () => {
  it('getRows builds the query string from the filters', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ rows: [], total: 0 }));
    await getRows('b1', { status: 'pending', duplicates: 'hide', limit: 200, offset: 400 }, fetcher);
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/import/batches/b1/rows?status=pending&duplicates=hide&limit=200&offset=400');
  });

  it('getRows with no filters sends no query string', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ rows: [], total: 0 }));
    await getRows('b1', {}, fetcher);
    expect(fetcher.mock.calls[0]?.[0]).toBe('/api/import/batches/b1/rows');
  });

  it('patchRow sends a PATCH with only the fields given', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ id: 'r1' }));
    await patchRow('r1', { category_id: null, remember: true }, fetcher);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe('/api/import/rows/r1');
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ category_id: null, remember: true });
  });

  it('approve sends row ids and returns the approved count', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ approved: 2 }));
    const res = await approve('b1', { row_ids: ['r1', 'r2'] }, fetcher);
    expect(res.approved).toBe(2);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ row_ids: ['r1', 'r2'] });
  });

  it('commit maps a 409 into ApiError with the server message', async () => {
    const fetcher: Fetcher = async () => json({ error: { code: 'conflict', message: '2 row(s) are still pending. Approve or skip them first.' } }, 409);
    await expect(commit('b1', {}, fetcher)).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });

  it('commit returns the counts from the server', async () => {
    const fetcher: Fetcher = async () =>
      json({ committed: 5, created: { accounts: 0, categories: 0, groups: 0, rules: 1 }, transactions: ['t1'] });
    const res = await commit('b1', {}, fetcher);
    expect(res.committed).toBe(5);
    expect(res.created.rules).toBe(1);
  });

  it('deleteBatch sends DELETE', async () => {
    const fetcher = vi.fn<Fetcher>(async () => json({ cancelled: true }));
    await deleteBatch('b1', fetcher);
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe('DELETE');
  });
});
