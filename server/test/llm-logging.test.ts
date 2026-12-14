import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FetchLike } from '../llm/providers.ts';
import { makeApp, makeTestDb, putJson, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const FAKE_KEY = 'test-key-0000-abcd';
const OPENAI_BODY = {
  provider: 'openai_compatible',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'test/model-1',
  api_key: FAKE_KEY,
};

/** Everything written to the console or to stdout/stderr while the test runs. */
function captureOutput() {
  const written: string[] = [];
  const spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
    vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write),
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write),
  ];
  return {
    text: () => written.join('\n'),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

describe('AI key never reaches logs or responses', () => {
  let t: TestDb;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    t = makeTestDb();
    output = captureOutput();
  });

  afterEach(() => {
    output.restore();
    t.close();
  });

  it('a provider error whose body text contains the key: no key in captured output or in the 502 answer', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(`bad key ${FAKE_KEY} echoed back`, { status: 401 }));
    const app = makeApp(t.db, DIST, false, { llmFetch: fetch });
    await putJson(app, '/api/llm/config', OPENAI_BODY);

    const res = await app.request('/api/llm/test', { method: 'POST' });
    const answer = await res.text();
    expect(res.status).toBe(502);
    expect(answer).not.toContain(FAKE_KEY);
    expect(answer).toContain('HTTP 401');

    expect(output.text()).not.toContain(FAKE_KEY);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('an unexpected server error whose message contains the key: 500 answer and logs hold no key', async () => {
    const app = makeApp(t.db, DIST, false, {
      llmProviderFactory: () => {
        throw new Error(`unexpected ${FAKE_KEY}`);
      },
    });
    await putJson(app, '/api/llm/config', OPENAI_BODY);

    const res = await app.request('/api/llm/test', { method: 'POST' });
    const answer = await res.text();
    expect(res.status).toBe(500);
    expect(answer).not.toContain(FAKE_KEY);

    expect(output.text()).not.toContain(FAKE_KEY);
    expect(output.text()).toContain('Server error:');
  });

  it('PUT and GET of the config write nothing to the console', async () => {
    const app = makeApp(t.db, DIST);
    await putJson(app, '/api/llm/config', OPENAI_BODY);
    await app.request('/api/llm/config');
    expect(output.text()).not.toContain(FAKE_KEY);
    expect(output.text()).toBe('');
  });
});
