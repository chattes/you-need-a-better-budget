// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type Fetcher } from '$lib/storage/api';
import { deleteLlmConfig, getLlmConfig, saveLlmConfig, testLlmConnection } from '$lib/api/llm';

const FAKE_KEY = 'test-key-0000-abcd';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('AI key api helper', () => {
  it('sends the key only in the PUT body', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      json({ configured: true, provider: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1', model: 'm', key_last4: 'abcd' })
    );
    const saved = await saveLlmConfig(
      { provider: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1', model: 'm', api_key: FAKE_KEY },
      fetcher
    );

    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe('/api/llm/config');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toMatchObject({ api_key: FAKE_KEY });
    expect(saved).toEqual({
      configured: true,
      provider: 'openai_compatible',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'm',
      key_last4: 'abcd'
    });
  });

  it('never sends the key on GET, DELETE or the test call', async () => {
    const fetcher = vi.fn<Fetcher>(async (url: string, init?: RequestInit) => {
      if (url === '/api/llm/test') return json({ ok: true, model: 'm', latency_ms: 12 });
      if (init?.method === 'DELETE') return json({ configured: false });
      return json({ configured: false, provider: null, base_url: null, model: null, key_last4: null });
    });
    await getLlmConfig(fetcher);
    await testLlmConnection(fetcher);
    await deleteLlmConfig(fetcher);

    for (const [, init] of fetcher.mock.calls) {
      expect(String(init?.body ?? '')).not.toContain(FAKE_KEY);
    }
    expect(fetcher.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)).toEqual([
      'GET /api/llm/config',
      'POST /api/llm/test',
      'DELETE /api/llm/config'
    ]);
  });

  it('GET parses the answer, which has no key field', async () => {
    const fetcher = vi.fn<Fetcher>(async () =>
      json({ configured: true, provider: 'anthropic', base_url: 'https://api.anthropic.com', model: 'claude-haiku-5-5', key_last4: 'abcd' })
    );
    const config = await getLlmConfig(fetcher);
    expect(config.key_last4).toBe('abcd');
    expect(Object.keys(config)).not.toContain('api_key');
    expect(JSON.stringify(config)).not.toContain(FAKE_KEY);
  });

  it('turns a 502 from the test call into ApiError with the server code and message', async () => {
    const fetcher: Fetcher = async () =>
      json({ error: { code: 'provider_error', message: 'The AI provider answered with HTTP 503.' } }, 502);
    const err = await testLlmConnection(fetcher).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, code: 'provider_error', message: 'The AI provider answered with HTTP 503.' });
  });
});
