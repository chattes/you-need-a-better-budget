import { describe, expect, it, vi } from 'vitest';
import {
  createProvider,
  ProviderError,
  type ChatRequest,
  type FetchLike,
  type ProviderEvent,
  type ProviderSettings,
} from '../llm/providers.ts';

const FAKE_KEY = 'test-key-0000-abcd';

function sse(lines: string[]): Response {
  return new Response(lines.map((line) => `${line}\n`).join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ANTHROPIC_SETTINGS: ProviderSettings = {
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-haiku-5-5',
  apiKey: FAKE_KEY,
};

const OPENAI_SETTINGS: ProviderSettings = {
  provider: 'openai_compatible',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'test/model-1',
  apiKey: FAKE_KEY,
};

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    system: 'Be brief.',
    messages: [{ role: 'user', content: 'Total for December?' }],
    tools: [{ name: 'get_total', description: 'Total for a month', inputSchema: { type: 'object' } }],
    stream: true,
    maxTokens: 64,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

const ANTHROPIC_STREAM = [
  'event: message_start',
  'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
  'data: {"type":"content_block_stop","index":0}',
  'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_total","input":{}}}',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"month\\":"}}',
  'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"2026-12\\"}"}}',
  'data: {"type":"content_block_stop","index":1}',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":21}}',
  'data: {"type":"message_stop"}',
];

const OPENAI_STREAM = [
  'data: {"choices":[{"delta":{"role":"assistant","content":"Hi "}}]}',
  'data: {"choices":[{"delta":{"content":"there"}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_total","arguments":"{\\"month\\":"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"2026-12\\"}"}}]}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
  'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":9}}',
  'data: [DONE]',
];

describe('anthropic adapter', () => {
  it('streams text and a tool call, with real usage', async () => {
    const fetch = vi.fn<FetchLike>(async () => sse(ANTHROPIC_STREAM));
    const events = await collect(createProvider(ANTHROPIC_SETTINGS, { fetch }).chat(request()));
    expect(events).toEqual([
      { type: 'text_delta', text: 'Hel' },
      { type: 'text_delta', text: 'lo' },
      { type: 'tool_call', id: 'toolu_1', name: 'get_total', input: { month: '2026-12' } },
      { type: 'done', inputTokens: 12, outputTokens: 21, estimated: false, stopReason: 'tool_use' },
    ]);
  });

  it('sends the key in x-api-key, the version header, and posts to /v1/messages', async () => {
    const fetch = vi.fn<FetchLike>(async () => sse(ANTHROPIC_STREAM));
    await collect(createProvider(ANTHROPIC_SETTINGS, { fetch }).chat(request()));
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-api-key')).toBe(FAKE_KEY);
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(init?.redirect).toBe('error');
  });

  it('reads a non-stream JSON answer', async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        content: [{ type: 'text', text: 'OK' }],
        usage: { input_tokens: 7, output_tokens: 1 },
      }),
    );
    const events = await collect(createProvider(ANTHROPIC_SETTINGS, { fetch }).chat(request({ stream: false })));
    expect(events).toEqual([
      { type: 'text_delta', text: 'OK' },
      { type: 'done', inputTokens: 7, outputTokens: 1, estimated: false },
    ]);
  });
});

describe('openai_compatible adapter', () => {
  it('streams text and tool_calls (arguments joined across chunks), with real usage', async () => {
    const fetch = vi.fn<FetchLike>(async () => sse(OPENAI_STREAM));
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request()));
    expect(events).toEqual([
      { type: 'text_delta', text: 'Hi ' },
      { type: 'text_delta', text: 'there' },
      { type: 'tool_call', id: 'call_1', name: 'get_total', input: { month: '2026-12' } },
      { type: 'done', inputTokens: 30, outputTokens: 9, estimated: false, stopReason: 'tool_calls' },
    ]);
  });

  it('asks for usage in the stream, uses Bearer auth, and posts to /chat/completions', async () => {
    const fetch = vi.fn<FetchLike>(async () => sse(OPENAI_STREAM));
    await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request()));
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${FAKE_KEY}`);
    const body = JSON.parse(String(init?.body)) as { stream: boolean; stream_options: unknown };
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('estimates usage as chars / 4 when the server sends none, and marks it estimated', async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      sse([
        'data: {"choices":[{"delta":{"content":"Hi "}}]}',
        'data: {"choices":[{"delta":{"content":"there"}}]}',
        'data: [DONE]',
      ]),
    );
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request()));
    const done = events.at(-1);
    expect(done).toMatchObject({ type: 'done', estimated: true, outputTokens: 2 });
    expect(done?.type === 'done' && done.inputTokens).toBeGreaterThan(0);
  });

  it('reads a non-stream JSON answer with tool calls', async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'get_total', arguments: '{"month":"2026-01"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    );
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request({ stream: false })));
    expect(events).toEqual([
      { type: 'tool_call', id: 'call_9', name: 'get_total', input: { month: '2026-01' } },
      { type: 'done', inputTokens: 4, outputTokens: 2, estimated: false },
    ]);
  });
});

describe('errors, redirects and timeouts', () => {
  it('a 401 becomes ProviderError with the status only; the body text never reaches the message', async () => {
    const bodyText = `invalid key ${FAKE_KEY} and private provider text`;
    const fetch = vi.fn<FetchLike>(async () => new Response(bodyText, { status: 401 }));
    const err = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    const providerError = err as ProviderError;
    expect(providerError.code).toBe('provider_error');
    expect(providerError.status).toBe(401);
    expect(providerError.message).toBe('The AI provider refused the key or the model (HTTP 401).');
    expect(providerError.message).not.toContain(FAKE_KEY);
    expect(providerError.message).not.toContain('private provider text');
  });

  it('does not follow a redirect: the call is made with redirect "error" and a 302 is a ProviderError', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } }));
    const err = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request())).catch((e: unknown) => e);
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(302);
  });

  it('a call that runs past the timeout is aborted and reported as provider_timeout', async () => {
    const fetch = vi.fn<FetchLike>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const provider = createProvider(OPENAI_SETTINGS, { fetch, timeoutMs: 20 });
    const err = await collect(provider.chat(request())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('provider_timeout');
    expect((err as ProviderError).message).toBe('The AI provider did not answer within 60 seconds.');
  });

  it('a network failure is ProviderError with no status', async () => {
    const fetch = vi.fn<FetchLike>(async () => {
      throw new TypeError('fetch failed');
    });
    const err = await collect(createProvider(OPENAI_SETTINGS, { fetch }).chat(request())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBeNull();
    expect((err as ProviderError).message).toBe('Could not reach the AI provider.');
  });
});

/** The done event of a finished stream. Fails the test when the stream ends without one. */
function doneOf(events: ProviderEvent[]): Extract<ProviderEvent, { type: 'done' }> {
  const done = events.at(-1);
  if (done?.type !== 'done') throw new Error('stream did not end with done');
  return done;
}

describe('stop reason (a cut-off answer must not be cached as complete)', () => {
  it('anthropic stream: the message_delta stop_reason is on done', async () => {
    const cut = ANTHROPIC_STREAM.map((l) => l.replace('"stop_reason":"tool_use"', '"stop_reason":"max_tokens"'));
    const events = await collect(createProvider(ANTHROPIC_SETTINGS, { fetch: async () => sse(cut) }).chat(request()));
    expect(doneOf(events).stopReason).toBe('max_tokens');
  });

  it('anthropic stream that ends before message_delta has no stop reason', async () => {
    const truncated = ANTHROPIC_STREAM.slice(0, 3);
    const events = await collect(createProvider(ANTHROPIC_SETTINGS, { fetch: async () => sse(truncated) }).chat(request()));
    expect(doneOf(events).stopReason).toBeUndefined();
  });

  it('anthropic stream that ends normally reports end_turn', async () => {
    const normal = ANTHROPIC_STREAM.map((l) => l.replace('"stop_reason":"tool_use"', '"stop_reason":"end_turn"'));
    const events = await collect(createProvider(ANTHROPIC_SETTINGS, { fetch: async () => sse(normal) }).chat(request()));
    expect(doneOf(events).stopReason).toBe('end_turn');
  });

  it('openai stream: finish_reason length is reported on done', async () => {
    const cut = OPENAI_STREAM.map((l) => l.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"'));
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch: async () => sse(cut) }).chat(request()));
    expect(doneOf(events).stopReason).toBe('length');
  });

  it('openai stream that ends with no finish_reason (cut off, [DONE] missing) has no stop reason', async () => {
    const truncated = ['data: {"choices":[{"delta":{"content":"Hi "}}]}', 'data: {"choices":[{"delta":{"content":"there"}}]}'];
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch: async () => sse(truncated) }).chat(request()));
    expect(doneOf(events).stopReason).toBeUndefined();
  });

  it('openai stream: finish_reason stop is reported on done', async () => {
    const normal = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      'data: [DONE]',
    ];
    const events = await collect(createProvider(OPENAI_SETTINGS, { fetch: async () => sse(normal) }).chat(request()));
    expect(doneOf(events).stopReason).toBe('stop');
  });

  it('non-stream JSON: stop_reason (anthropic) and finish_reason (openai) are reported', async () => {
    const a = await collect(
      createProvider(ANTHROPIC_SETTINGS, {
        fetch: async () =>
          jsonResponse({ content: [{ type: 'text', text: 'OK' }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 1 } }),
      }).chat(request({ stream: false })),
    );
    expect(doneOf(a).stopReason).toBe('max_tokens');
    const o = await collect(
      createProvider(OPENAI_SETTINGS, {
        fetch: async () =>
          jsonResponse({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'length' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      }).chat(request({ stream: false })),
    );
    expect(doneOf(o).stopReason).toBe('length');
  });
});
