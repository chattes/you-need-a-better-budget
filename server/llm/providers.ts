// AI provider layer (plan section 11b). Two real adapters and a mock for tests.
// Every adapter talks to the network only through the injected fetch, so tests use a fake.

export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  /** Set on tool results (role 'tool') and on assistant tool calls. */
  toolCallId?: string;
  toolName?: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  // stopReason is the provider's end marker (anthropic stop_reason, openai finish_reason). Missing = no marker seen.
  | { type: 'done'; inputTokens: number; outputTokens: number; estimated: boolean; stopReason?: string };

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolDef[];
  stream: boolean;
  maxTokens: number;
  signal: AbortSignal;
}

export type ProviderName = 'anthropic' | 'openai_compatible' | 'mock';

export interface ChatProvider {
  readonly name: ProviderName;
  chat(req: ChatRequest): AsyncIterable<ProviderEvent>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Plan section 7: no call may take longer than 60 seconds. */
export const PROVIDER_TIMEOUT_MS = 60_000;
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';

/** A whole non-stream answer, or one stream line, may not be longer than 1 MB. */
export const MAX_ANSWER_BYTES = 1024 * 1024;
export const MAX_SSE_LINE_CHARS = 1024 * 1024;

/** provider_error: call failed or non-2xx. provider_timeout: over 60 s. bad_response: 2xx but not a usable answer. */
export type ProviderErrorCode = 'provider_error' | 'provider_timeout' | 'bad_response';

/**
 * A provider call failed. The message is fixed text built from the code and the HTTP status only.
 * It never holds the key or any text from the provider's response body.
 */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | null;

  constructor(code: ProviderErrorCode, status: number | null) {
    super(providerMessage(code, status));
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

function providerMessage(code: ProviderErrorCode, status: number | null): string {
  if (code === 'provider_timeout') return 'The AI provider did not answer within 60 seconds.';
  if (code === 'bad_response') return 'The AI provider answered, but not in the expected way.';
  if (status === null) return 'Could not reach the AI provider.';
  if (status === 401 || status === 403) return `The AI provider refused the key or the model (HTTP ${status}).`;
  return `The AI provider answered with HTTP ${status}.`;
}

export interface ProviderSettings {
  provider: 'anthropic' | 'openai_compatible';
  /** Normalised base URL, no trailing slash. */
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface ProviderOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

export function createProvider(settings: ProviderSettings, options: ProviderOptions = {}): ChatProvider {
  const fetcher: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  const transport = { fetcher, timeoutMs };
  const name = settings.provider;
  return {
    name,
    chat: (req) =>
      settings.provider === 'anthropic'
        ? anthropicChat(settings, transport, req)
        : openAiChat(settings, transport, req),
  };
}

/** Test-only provider. Replays scripted events. Never offered in the UI. */
export function createMockProvider(
  script: ProviderEvent[] | ((req: ChatRequest) => ProviderEvent[]),
): ChatProvider {
  return {
    name: 'mock',
    async *chat(req: ChatRequest): AsyncGenerator<ProviderEvent> {
      const events = typeof script === 'function' ? script(req) : script;
      for (const event of events) yield event;
    },
  };
}

// ---------- shared transport ----------

interface Transport {
  fetcher: FetchLike;
  timeoutMs: number;
}

interface HttpRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  stream: boolean;
}

/**
 * One POST. The timeout covers the whole call, including reading the stream.
 * redirect is 'error' (no redirect is followed). A non-2xx answer is not read: only its status is kept.
 */
async function* exchange(
  transport: Transport,
  request: HttpRequest,
  handle: (res: Response) => AsyncGenerator<ProviderEvent>,
): AsyncGenerator<ProviderEvent> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, transport.timeoutMs);
  const forwardAbort = () => controller.abort();
  request.signal.addEventListener('abort', forwardAbort, { once: true });

  try {
    let res: Response;
    try {
      res = await transport.fetcher(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(request.body),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      throw timedOut ? new ProviderError('provider_timeout', null) : new ProviderError('provider_error', null);
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderError('provider_error', res.status);
    }

    try {
      yield* handle(res);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw timedOut ? new ProviderError('provider_timeout', null) : new ProviderError('provider_error', null);
    }
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', forwardAbort);
  }
}

/** Yields the payload of each `data:` line of an SSE body. */
async function* sseData(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) yield line.slice(5).trimStart();
        newline = buffer.indexOf('\n');
      }
      // What is left is an unfinished line. Too long means the provider is not sending normal events.
      if (buffer.length > MAX_SSE_LINE_CHARS) throw badResponse();
    }
    const tail = buffer.replace(/\r$/, '');
    if (tail.startsWith('data:')) yield tail.slice(5).trimStart();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function badResponse(): ProviderError {
  return new ProviderError('bad_response', null);
}

function parseJsonObject(text: string): Json {
  try {
    return asObject(JSON.parse(text));
  } catch {
    throw badResponse();
  }
}

/** Tool arguments arrive as a JSON string. Empty means no arguments. */
function parseToolInput(text: string): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw badResponse();
  }
}

/** Reads a response body as text. More than maxBytes is refused with bad_response. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw badResponse();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** A whole non-stream answer must be one JSON object of at most 1 MB. Anything else is bad_response. */
async function readAnswerJson(res: Response): Promise<Json> {
  const text = await readCapped(res, MAX_ANSWER_BYTES);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw badResponse();
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw badResponse();
  return value as Json;
}

/** For replaying a stored tool call: keep what parses, otherwise send an empty object. */
function toolArgsForReplay(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

// ---------- anthropic ----------

function anthropicChat(settings: ProviderSettings, transport: Transport, req: ChatRequest): AsyncGenerator<ProviderEvent> {
  const messages = req.messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }] };
    }
    if (m.role === 'assistant' && m.toolCallId) {
      return {
        role: 'assistant',
        content: [{ type: 'tool_use', id: m.toolCallId, name: m.toolName ?? '', input: toolArgsForReplay(m.content) }],
      };
    }
    return { role: m.role, content: m.content };
  });
  const body = {
    model: settings.model,
    max_tokens: req.maxTokens,
    stream: req.stream,
    messages,
    ...(req.system ? { system: req.system } : {}),
    ...(req.tools.length > 0
      ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }
      : {}),
  };
  const estimatedInput = estimateTokens(JSON.stringify({ system: req.system, messages, tools: req.tools }).length);

  return exchange(
    transport,
    {
      url: `${settings.baseUrl}/v1/messages`,
      headers: {
        'content-type': 'application/json',
        accept: req.stream ? 'text/event-stream' : 'application/json',
        'x-api-key': settings.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body,
      signal: req.signal,
      stream: req.stream,
    },
    (res) => (req.stream ? anthropicStream(res, estimatedInput) : anthropicJson(res, estimatedInput)),
  );
}

async function* anthropicJson(res: Response, estimatedInput: number): AsyncGenerator<ProviderEvent> {
  const body = await readAnswerJson(res);
  const blocks = asArray(body.content).map(asObject);
  const hasText = blocks.some((b) => b.type === 'text' && asString(b.text) !== '');
  const hasToolUse = blocks.some((b) => b.type === 'tool_use');
  // No text and no tool call means there is no answer to show.
  if (!hasText && !hasToolUse) throw badResponse();
  let outChars = 0;
  for (const b of blocks) {
    if (b.type === 'text') {
      const text = asString(b.text);
      outChars += text.length;
      yield { type: 'text_delta', text };
    } else if (b.type === 'tool_use') {
      yield { type: 'tool_call', id: asString(b.id), name: asString(b.name), input: b.input ?? {} };
    }
  }
  const usage = asObject(body.usage);
  yield finalUsage(asNumber(usage.input_tokens), asNumber(usage.output_tokens), estimatedInput, outChars, asString(body.stop_reason));
}

async function* anthropicStream(res: Response, estimatedInput: number): AsyncGenerator<ProviderEvent> {
  const tools = new Map<number, { id: string; name: string; json: string }>();
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let outChars = 0;
  let stopReason = '';

  for await (const data of sseData(res)) {
    const ev = parseJsonObject(data);
    switch (ev.type) {
      case 'message_start':
        inputTokens = asNumber(asObject(asObject(ev.message).usage).input_tokens) ?? inputTokens;
        break;
      case 'content_block_start': {
        const block = asObject(ev.content_block);
        if (block.type === 'tool_use') {
          tools.set(asNumber(ev.index) ?? 0, { id: asString(block.id), name: asString(block.name), json: '' });
        }
        break;
      }
      case 'content_block_delta': {
        const delta = asObject(ev.delta);
        if (delta.type === 'text_delta') {
          const text = asString(delta.text);
          outChars += text.length;
          yield { type: 'text_delta', text };
        } else if (delta.type === 'input_json_delta') {
          const tool = tools.get(asNumber(ev.index) ?? 0);
          if (tool) tool.json += asString(delta.partial_json);
        }
        break;
      }
      case 'content_block_stop': {
        const index = asNumber(ev.index) ?? 0;
        const tool = tools.get(index);
        if (tool) {
          tools.delete(index);
          yield { type: 'tool_call', id: tool.id, name: tool.name, input: parseToolInput(tool.json) };
        }
        break;
      }
      case 'message_delta':
        outputTokens = asNumber(asObject(ev.usage).output_tokens) ?? outputTokens;
        stopReason = asString(asObject(ev.delta).stop_reason) || stopReason;
        break;
      case 'error':
        throw new ProviderError('provider_error', null);
      default:
        break;
    }
  }
  yield finalUsage(inputTokens, outputTokens, estimatedInput, outChars, stopReason);
}

// ---------- openai_compatible ----------

function openAiChat(settings: ProviderSettings, transport: Transport, req: ChatRequest): AsyncGenerator<ProviderEvent> {
  const messages: unknown[] = [];
  if (req.system) messages.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content });
    } else if (m.role === 'assistant' && m.toolCallId) {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: m.toolCallId, type: 'function', function: { name: m.toolName ?? '', arguments: m.content } }],
      });
    } else {
      messages.push({ role: m.role, content: m.content });
    }
  }
  const body = {
    model: settings.model,
    max_tokens: req.maxTokens,
    stream: req.stream,
    messages,
    ...(req.stream ? { stream_options: { include_usage: true } } : {}),
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }
      : {}),
  };
  const estimatedInput = estimateTokens(JSON.stringify({ messages, tools: req.tools }).length);

  return exchange(
    transport,
    {
      url: `${settings.baseUrl}/chat/completions`,
      headers: {
        'content-type': 'application/json',
        accept: req.stream ? 'text/event-stream' : 'application/json',
        authorization: `Bearer ${settings.apiKey}`,
      },
      body,
      signal: req.signal,
      stream: req.stream,
    },
    (res) => (req.stream ? openAiStream(res, estimatedInput) : openAiJson(res, estimatedInput)),
  );
}

async function* openAiJson(res: Response, estimatedInput: number): AsyncGenerator<ProviderEvent> {
  const body = await readAnswerJson(res);
  const first = asArray(body.choices)[0];
  if (first === undefined) throw badResponse();
  const message = asObject(asObject(first).message);
  const finishReason = asString(asObject(first).finish_reason);
  const text = asString(message.content);
  const toolCalls = asArray(message.tool_calls);
  // No text and no tool call means there is no answer to show.
  if (text === '' && toolCalls.length === 0) throw badResponse();
  if (text) yield { type: 'text_delta', text };
  for (const call of toolCalls) {
    const c = asObject(call);
    const fn = asObject(c.function);
    yield { type: 'tool_call', id: asString(c.id), name: asString(fn.name), input: parseToolInput(asString(fn.arguments)) };
  }
  const usage = asObject(body.usage);
  yield finalUsage(asNumber(usage.prompt_tokens), asNumber(usage.completion_tokens), estimatedInput, text.length, finishReason);
}

async function* openAiStream(res: Response, estimatedInput: number): AsyncGenerator<ProviderEvent> {
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let outChars = 0;
  let finishReason = '';

  for await (const data of sseData(res)) {
    if (data === '[DONE]') break;
    const ev = parseJsonObject(data);
    // Some servers send "usage": null on every chunk. Only a real usage object counts.
    if (typeof ev.usage === 'object' && ev.usage !== null) {
      const usage = asObject(ev.usage);
      inputTokens = asNumber(usage.prompt_tokens) ?? inputTokens;
      outputTokens = asNumber(usage.completion_tokens) ?? outputTokens;
    }
    for (const choice of asArray(ev.choices)) {
      finishReason = asString(asObject(choice).finish_reason) || finishReason;
      const delta = asObject(asObject(choice).delta);
      const text = asString(delta.content);
      if (text) {
        outChars += text.length;
        yield { type: 'text_delta', text };
      }
      for (const item of asArray(delta.tool_calls)) {
        const t = asObject(item);
        const index = asNumber(t.index) ?? 0;
        const entry = calls.get(index) ?? { id: '', name: '', args: '' };
        if (asString(t.id)) entry.id = asString(t.id);
        const fn = asObject(t.function);
        if (asString(fn.name)) entry.name = asString(fn.name);
        entry.args += asString(fn.arguments);
        calls.set(index, entry);
      }
    }
  }

  for (const index of [...calls.keys()].sort((a, b) => a - b)) {
    const call = calls.get(index);
    if (call) yield { type: 'tool_call', id: call.id, name: call.name, input: parseToolInput(call.args) };
  }
  yield finalUsage(inputTokens, outputTokens, estimatedInput, outChars, finishReason);
}

/** Real usage when the provider sent it. Otherwise chars / 4, marked estimated. */
function finalUsage(
  inputTokens: number | null,
  outputTokens: number | null,
  estimatedInput: number,
  outChars: number,
  stopReason: string,
): ProviderEvent {
  const estimated = inputTokens === null || outputTokens === null;
  return {
    type: 'done',
    inputTokens: inputTokens ?? estimatedInput,
    outputTokens: outputTokens ?? estimateTokens(outChars),
    estimated,
    // Only a real end marker is passed on. Empty means the provider sent none.
    ...(stopReason ? { stopReason } : {}),
  };
}
