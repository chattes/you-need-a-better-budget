import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockProvider, ProviderError, type FetchLike, type ProviderEvent } from '../llm/providers.ts';
import { makeApp, makeTestDb, putJson, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const FAKE_KEY = 'test-key-0000-abcd';
const NOW = new Date('2026-12-13T12:00:00.000Z');
const OPENAI_BODY = {
  provider: 'openai_compatible',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'test/model-1',
  api_key: FAKE_KEY,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Fake fetch for the provider. Records each call. Answers with OK JSON unless told otherwise. */
function fakeFetch(answer: () => Response = () => json({ choices: [{ message: { content: 'OK' } }] })) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn = vi.fn<FetchLike>(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer();
  });
  return { fn, calls };
}

describe('AI key config routes', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;
  let fetch: ReturnType<typeof fakeFetch>;

  beforeEach(() => {
    t = makeTestDb();
    fetch = fakeFetch();
    app = makeApp(t.db, DIST, false, { now: () => NOW, llmFetch: fetch.fn });
  });

  afterEach(() => {
    t.close();
  });

  it('PUT then GET returns the last 4 characters only, and no route answer holds the full key', async () => {
    const put = await putJson(app, '/api/llm/config', OPENAI_BODY);
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(FAKE_KEY);
    expect(JSON.parse(putText)).toEqual({
      configured: true,
      provider: 'openai_compatible',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'test/model-1',
      key_last4: 'abcd',
      usable: true,
    });

    const get = await app.request('/api/llm/config');
    const getText = await get.text();
    expect(getText).not.toContain(FAKE_KEY);
    expect(JSON.parse(getText)).toMatchObject({ configured: true, key_last4: 'abcd' });

    const state = await app.request('/api/state');
    const stateText = await state.text();
    expect(stateText).not.toContain(FAKE_KEY);
    expect(JSON.parse(stateText).llm).toEqual({
      configured: true,
      provider: 'openai_compatible',
      model: 'test/model-1',
      key_last4: 'abcd',
      usable: true,
    });
  });

  it('the raw database files (budget.db and -wal) never contain the key', async () => {
    await putJson(app, '/api/llm/config', OPENAI_BODY);
    await app.request('/api/llm/config');
    const files = readdirSync(t.dir).filter((name) => name.startsWith('budget.db'));
    expect(files).toContain('budget.db');
    for (const name of files) {
      const bytes = readFileSync(join(t.dir, name));
      expect(bytes.indexOf(FAKE_KEY)).toBe(-1);
    }
  });

  it('an empty api_key keeps the stored key, and the next test call still uses it', async () => {
    await putJson(app, '/api/llm/config', OPENAI_BODY);
    const put = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, model: 'test/model-2', api_key: '' });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ model: 'test/model-2', key_last4: 'abcd' });

    const test = await app.request('/api/llm/test', { method: 'POST' });
    expect(test.status).toBe(200);
    const headers = new Headers(fetch.calls[0]?.init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${FAKE_KEY}`);
  });

  it('an empty api_key with no stored key is refused with 400 invalid_input', async () => {
    const res = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, api_key: '' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_input');
  });

  it.each([
    ['plain http to a public host', 'http://example.com/v1'],
    ['user name and password in the URL', 'https://user:pw@x.example/v1'],
    ['ftp scheme', 'ftp://x.example/v1'],
    ['a query string', 'https://x.example/v1?key=1'],
    ['a fragment', 'https://x.example/v1#top'],
    ['not a URL', 'not a url'],
  ])('refuses a base URL with %s', async (_label, baseUrl) => {
    const res = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, base_url: baseUrl });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('invalid_input');
    expect(body.error.message).not.toContain(FAKE_KEY);
  });

  it('accepts http on localhost, 127.0.0.1 and [::1]', async () => {
    for (const baseUrl of ['http://localhost:11434/v1', 'http://127.0.0.1:9/v1', 'http://[::1]:9/v1']) {
      const res = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, base_url: baseUrl });
      expect(res.status).toBe(200);
    }
  });

  it('anthropic uses the default base URL when none is sent', async () => {
    const res = await putJson(app, '/api/llm/config', {
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      api_key: FAKE_KEY,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: 'anthropic', base_url: 'https://api.anthropic.com' });
  });

  it('refuses a key with spaces inside, a key that is too short, and a bad model name', async () => {
    expect((await putJson(app, '/api/llm/config', { ...OPENAI_BODY, api_key: 'abc def ghi jkl' })).status).toBe(400);
    expect((await putJson(app, '/api/llm/config', { ...OPENAI_BODY, api_key: 'abc' })).status).toBe(400);
    expect((await putJson(app, '/api/llm/config', { ...OPENAI_BODY, model: '' })).status).toBe(400);
  });

  it('refuses a PUT body over 8 KB with 413, and a non-JSON body with 400', async () => {
    const big = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, model: 'm'.repeat(9000) });
    expect(big.status).toBe(413);
    const notJson = await app.request('/api/llm/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    expect(notJson.status).toBe(400);
    expect(((await notJson.json()) as { error: { code: string } }).error.code).toBe('invalid_input');
  });

  it('DELETE removes the row and the key, and /api/state follows', async () => {
    await putJson(app, '/api/llm/config', OPENAI_BODY);
    const del = await app.request('/api/llm/config', { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ configured: false });

    expect(await (await app.request('/api/llm/config')).json()).toEqual({
      configured: false,
      provider: null,
      base_url: null,
      model: null,
      key_last4: null,
      usable: false,
    });
    const state = (await (await app.request('/api/state')).json()) as { llm: { configured: boolean } };
    expect(state.llm.configured).toBe(false);
    const rows = t.db.prepare('SELECT COUNT(*) AS n FROM llm_config').get();
    expect(Number(rows?.n)).toBe(0);
  });

  it('POST /api/llm/test answers 409 ai_not_configured when no key is saved', async () => {
    const res = await app.request('/api/llm/test', { method: 'POST' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('ai_not_configured');
  });

  it('POST /api/llm/test with the mock provider answers ok', async () => {
    const script: ProviderEvent[] = [
      { type: 'text_delta', text: 'OK' },
      { type: 'done', inputTokens: 5, outputTokens: 1, estimated: false },
    ];
    const mockApp = makeApp(t.db, DIST, false, {
      now: () => NOW,
      llmFetch: fetch.fn,
      llmProviderFactory: () => createMockProvider(script),
    });
    await putJson(mockApp, '/api/llm/config', OPENAI_BODY);
    const res = await mockApp.request('/api/llm/test', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; model: string; latency_ms: number };
    expect(body.ok).toBe(true);
    expect(body.model).toBe('test/model-1');
    expect(body.latency_ms).toBeGreaterThanOrEqual(0);
    expect(fetch.fn).not.toHaveBeenCalled();
  });

  it('POST /api/llm/test with a failing provider answers 502 provider_error, plain text, no key', async () => {
    const failApp = makeApp(t.db, DIST, false, {
      now: () => NOW,
      llmProviderFactory: () =>
        createMockProvider(() => {
          throw new ProviderError('provider_error', 503);
        }),
    });
    await putJson(failApp, '/api/llm/config', OPENAI_BODY);
    const res = await failApp.request('/api/llm/test', { method: 'POST' });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(FAKE_KEY);
    expect(JSON.parse(text)).toEqual({
      error: { code: 'provider_error', message: 'The AI provider answered with HTTP 503.' },
    });
  });
});
