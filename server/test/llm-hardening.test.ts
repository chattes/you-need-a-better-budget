import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { kekFromAppSecret } from '../llm/crypto.ts';
import {
  createProvider,
  MAX_ANSWER_BYTES,
  MAX_SSE_LINE_CHARS,
  ProviderError,
  type FetchLike,
  type ProviderSettings,
} from '../llm/providers.ts';
import { makeApp, makeTestDb, putJson, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const FAKE_KEY = 'test-key-0000-abcd';
const NEW_KEY = 'new-key-1111-wxyz';
const NOW = new Date('2026-12-13T12:00:00.000Z');
const OTHER_APP_SECRET = 'a-different-app-secret-0123456789';
const OPENAI_BODY = {
  provider: 'openai_compatible',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'test/model-1',
  api_key: FAKE_KEY,
};
const ANSWER_BAD = 'The AI provider answered, but not in the expected way.';
const KEY_UNREADABLE = 'Your saved AI key cannot be read. The secret changed. Enter the key again.';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function fakeFetch(answer: () => Response = () => json({ choices: [{ message: { content: 'OK' } }] })) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn = vi.fn<FetchLike>(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer();
  });
  return { fn, calls };
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('a saved key stays with its own provider and address', () => {
  let t: TestDb;
  let fetch: ReturnType<typeof fakeFetch>;
  let app: ReturnType<typeof makeApp>;

  beforeEach(async () => {
    t = makeTestDb();
    fetch = fakeFetch();
    app = makeApp(t.db, DIST, false, { now: () => NOW, llmFetch: fetch.fn });
    await putJson(app, '/api/llm/config', OPENAI_BODY);
  });

  afterEach(() => {
    t.close();
  });

  it('refuses an empty api_key when the address changes, and the stored address does not change', async () => {
    const res = await putJson(app, '/api/llm/config', {
      ...OPENAI_BODY,
      base_url: 'https://attacker.example/v1',
      api_key: '',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: 'invalid_input', message: 'Enter the key again when you change the provider or address.' },
    });

    const config = (await (await app.request('/api/llm/config')).json()) as { base_url: string };
    expect(config.base_url).toBe('https://openrouter.ai/api/v1');
    expect(fetch.fn).not.toHaveBeenCalled();
  });

  it('refuses an empty api_key when the provider changes', async () => {
    const res = await putJson(app, '/api/llm/config', { provider: 'anthropic', model: 'claude-haiku-5-5', api_key: '' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_input');
  });

  it('keeps the stored key when provider and address are the same and only the model changes', async () => {
    const res = await putJson(app, '/api/llm/config', { ...OPENAI_BODY, model: 'test/model-2', api_key: '' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ model: 'test/model-2', key_last4: 'abcd', usable: true });

    const test = await app.request('/api/llm/test', { method: 'POST' });
    expect(test.status).toBe(200);
    expect(fetch.calls[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(new Headers(fetch.calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${FAKE_KEY}`);
  });
});

describe('an answer that is not a real answer is never ok', () => {
  let t: TestDb;

  beforeEach(() => {
    t = makeTestDb();
  });

  afterEach(() => {
    t.close();
  });

  async function testWith(answer: () => Response, provider: 'openai' | 'anthropic' = 'openai') {
    const app = makeApp(t.db, DIST, false, { now: () => NOW, llmFetch: fakeFetch(answer).fn });
    const body =
      provider === 'openai'
        ? OPENAI_BODY
        : { provider: 'anthropic', model: 'claude-haiku-5-5', api_key: FAKE_KEY };
    await putJson(app, '/api/llm/config', body);
    return app.request('/api/llm/test', { method: 'POST' });
  }

  it.each([
    ['an HTML login page with status 200', () => new Response('<html>Sign in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['an empty body', () => new Response('', { status: 200 })],
    ['an empty JSON object', () => json({})],
    ['JSON with no choices', () => json({ choices: [] })],
    ['a choice with no content', () => json({ choices: [{ message: { content: '' } }] })],
    ['a choice with no message', () => json({ choices: [{}] })],
  ])('OpenAI-compatible: %s gives 502 bad_response, not ok', async (_label, answer) => {
    const res = await testWith(answer);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: { code: 'bad_response', message: ANSWER_BAD } });
  });

  it.each([
    ['an empty JSON object', () => json({})],
    ['a content list with no text', () => json({ content: [{ type: 'text', text: '' }] })],
    ['HTML with status 200', () => new Response('<html></html>', { status: 200 })],
  ])('Anthropic: %s gives 502 bad_response, not ok', async (_label, answer) => {
    const res = await testWith(answer, 'anthropic');
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('bad_response');
  });

  it('a real OK answer still gives 200 ok', async () => {
    const res = await testWith(() => json({ choices: [{ message: { content: 'OK' } }] }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('an answer over 1 MB gives 502 bad_response', async () => {
    const big = JSON.stringify({ choices: [{ message: { content: 'a'.repeat(MAX_ANSWER_BYTES + 10) } }] });
    const res = await testWith(() => new Response(big, { status: 200 }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('bad_response');
  });
});

describe('stream line limits', () => {
  const SETTINGS: ProviderSettings = {
    provider: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'test/model-1',
    apiKey: FAKE_KEY,
  };
  const request = {
    system: '',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [],
    stream: true,
    maxTokens: 8,
    signal: new AbortController().signal,
  };

  async function failureOf(body: string): Promise<unknown> {
    const fetch = vi.fn<FetchLike>(async () => new Response(body, { status: 200 }));
    return collect(createProvider(SETTINGS, { fetch }).chat(request)).catch((e: unknown) => e);
  }

  it('a line longer than 1 MB without a line break is refused as bad_response', async () => {
    const err = await failureOf(`data: ${'a'.repeat(MAX_SSE_LINE_CHARS + 10)}`);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('bad_response');
    expect((err as ProviderError).message).toBe(ANSWER_BAD);
  });

  it('a stream line that is not JSON is refused as bad_response', async () => {
    const err = await failureOf('data: not json\n');
    expect((err as ProviderError).code).toBe('bad_response');
  });
});

describe('saved key that cannot be opened (APP_SECRET changed)', () => {
  let t: TestDb;
  let fetch: ReturnType<typeof fakeFetch>;

  beforeEach(async () => {
    t = makeTestDb();
    fetch = fakeFetch();
    const first = makeApp(t.db, DIST, false, { now: () => NOW, llmFetch: fetch.fn });
    await putJson(first, '/api/llm/config', OPENAI_BODY);
  });

  afterEach(() => {
    t.close();
  });

  it('GET config and state say usable:false with key_unreadable; the row is kept', async () => {
    const changed = makeApp(t.db, DIST, false, {
      now: () => NOW,
      llmFetch: fetch.fn,
      kek: kekFromAppSecret(OTHER_APP_SECRET),
    });
    const config = await changed.request('/api/llm/config');
    expect(config.status).toBe(200);
    const configText = await config.text();
    expect(configText).not.toContain(FAKE_KEY);
    expect(JSON.parse(configText)).toEqual({
      configured: true,
      provider: 'openai_compatible',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'test/model-1',
      key_last4: 'abcd',
      usable: false,
      error: { code: 'key_unreadable', message: KEY_UNREADABLE },
    });

    const state = (await (await changed.request('/api/state')).json()) as { llm: Record<string, unknown> };
    expect(state.llm).toEqual({
      configured: true,
      provider: 'openai_compatible',
      model: 'test/model-1',
      key_last4: 'abcd',
      usable: false,
    });

    const rows = t.db.prepare('SELECT COUNT(*) AS n FROM llm_config').get();
    expect(Number(rows?.n)).toBe(1);
  });

  it('POST /api/llm/test answers 409 key_unreadable and makes no provider call', async () => {
    const changed = makeApp(t.db, DIST, false, {
      now: () => NOW,
      llmFetch: fetch.fn,
      kek: kekFromAppSecret(OTHER_APP_SECRET),
    });
    const res = await changed.request('/api/llm/test', { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: 'key_unreadable', message: KEY_UNREADABLE } });
    expect(fetch.fn).not.toHaveBeenCalled();
  });

  it('a new key entered with the new APP_SECRET replaces the row and works', async () => {
    const changed = makeApp(t.db, DIST, false, {
      now: () => NOW,
      llmFetch: fetch.fn,
      kek: kekFromAppSecret(OTHER_APP_SECRET),
    });
    const put = await putJson(changed, '/api/llm/config', { ...OPENAI_BODY, api_key: NEW_KEY });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ usable: true, key_last4: 'wxyz' });

    const test = await changed.request('/api/llm/test', { method: 'POST' });
    expect(test.status).toBe(200);
    expect(new Headers(fetch.calls[0]?.init?.headers).get('authorization')).toBe(`Bearer ${NEW_KEY}`);
  });
});
