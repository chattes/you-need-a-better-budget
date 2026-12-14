// Typed client for the budget chat API (plan 5.6, 5.8). Shapes mirror server/chat/routes.ts and stream.ts.
// Every function takes an optional fetcher, so tests can fake the network.
import { apiJson, type Fetcher } from '$lib/storage/api';
import { streamSse } from './sse';

export interface ChatThreadSummary {
  id: string;
  title: string;
  updated_at: string;
}

export interface ChatMessageView {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}

export interface ChatThreadView {
  id: string;
  title: string;
  messages: ChatMessageView[];
}

/** One event of a chat reply, in the order the server sends them. Unknown event names are skipped. */
export type ChatStreamEvent =
  | { type: 'message_start'; messageId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string }
  | { type: 'tool_result'; id: string; summary: string }
  | { type: 'message_done'; messageId: string; inputTokens: number; outputTokens: number }
  | { type: 'error'; code: string; message: string };

export function listThreads(fetcher?: Fetcher): Promise<{ threads: ChatThreadSummary[] }> {
  return apiJson<{ threads: ChatThreadSummary[] }>('/chat/threads', {}, fetcher);
}

export function createThread(
  title?: string,
  fetcher?: Fetcher
): Promise<{ id: string; title: string; created_at: string }> {
  return apiJson<{ id: string; title: string; created_at: string }>(
    '/chat/threads',
    { method: 'POST', body: JSON.stringify(title ? { title } : {}) },
    fetcher
  );
}

export function getThread(id: string, fetcher?: Fetcher): Promise<ChatThreadView> {
  return apiJson<ChatThreadView>(`/chat/threads/${encodeURIComponent(id)}`, {}, fetcher);
}

export function deleteThread(id: string, fetcher?: Fetcher): Promise<{ deleted: true }> {
  return apiJson<{ deleted: true }>(
    `/chat/threads/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    fetcher
  );
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Turns one raw SSE event into a typed event. Null for names this client does not know. */
export function toChatEvent(event: string, data: unknown): ChatStreamEvent | null {
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  switch (event) {
    case 'message_start':
      return { type: 'message_start', messageId: str(d.message_id) };
    case 'text_delta':
      return { type: 'text_delta', text: str(d.text) };
    case 'tool_call':
      return { type: 'tool_call', id: str(d.id), name: str(d.name) };
    case 'tool_result':
      return { type: 'tool_result', id: str(d.id), summary: str(d.summary) };
    case 'message_done':
      return {
        type: 'message_done',
        messageId: str(d.message_id),
        inputTokens: num(d.input_tokens),
        outputTokens: num(d.output_tokens)
      };
    case 'error':
      return {
        type: 'error',
        code: str(d.code) || 'provider_error',
        message: str(d.message) || 'The chat stopped.'
      };
    default:
      return null;
  }
}

/** The browser's local calendar day, YYYY-MM-DD (not UTC). The server uses it as "today". */
export function localDate(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Sends one question and yields the reply's events as they arrive.
 * The body carries `client_date` (the local day) so "today" matches the user's clock.
 * Throws ApiError (409 ai_not_configured, 409 conflict, 429 cap_reached, 400 invalid_input) before any event when the server refuses.
 * An AbortSignal stops the stream with an AbortError.
 */
export async function* sendMessage(
  threadId: string,
  content: string,
  options: { signal?: AbortSignal; fetcher?: Fetcher; clientDate?: string } = {}
): AsyncGenerator<ChatStreamEvent> {
  const stream = streamSse(`/chat/threads/${encodeURIComponent(threadId)}/messages`, {
    method: 'POST',
    body: { content, client_date: options.clientDate ?? localDate() },
    signal: options.signal,
    fetcher: options.fetcher
  });
  for await (const raw of stream) {
    let data: unknown = null;
    try {
      data = JSON.parse(raw.data) as unknown;
    } catch {
      data = null;
    }
    const event = toChatEvent(raw.event, data);
    if (event) yield event;
  }
}
