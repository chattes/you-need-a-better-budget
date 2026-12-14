// Typed client for the dashboard summary API (plan 5.7, 5.8). Shapes mirror server/summary/routes.ts.
// GET only reads the cache. POST /refresh streams one AI reply. Both take an optional fetcher for tests.
import { apiJson, type Fetcher } from '$lib/storage/api';
import { streamSse } from './sse';
import { localDate } from './chat-client';

export interface SummaryView {
  text: string | null;
  data_hash: string;
  model: string | null;
  created_at: string | null;
  stale: boolean;
  ai_configured: boolean;
}

/** One event of a summary refresh, in the order the server sends them. Unknown names are skipped. */
export type SummaryStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'done'; dataHash: string; createdAt: string }
  | { type: 'error'; code: string; message: string };

/** The cached summary for the user's day. Never calls the AI. */
export function getSummary(clientDate: string = localDate(), fetcher?: Fetcher): Promise<SummaryView> {
  return apiJson<SummaryView>(`/summary?client_date=${encodeURIComponent(clientDate)}`, {}, fetcher);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Turns one raw SSE event into a typed event. Null for names this client does not know. */
export function toSummaryEvent(event: string, data: unknown): SummaryStreamEvent | null {
  const d = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  switch (event) {
    case 'text_delta':
      return { type: 'text_delta', text: str(d.text) };
    case 'done':
      return { type: 'done', dataHash: str(d.data_hash), createdAt: str(d.created_at) };
    case 'error':
      return {
        type: 'error',
        code: str(d.code) || 'provider_error',
        message: str(d.message) || 'The summary stopped. Try again.'
      };
    default:
      return null;
  }
}

/**
 * Asks for a new summary and yields its events as they arrive. Throws ApiError before any event when the
 * server refuses (409 ai_not_configured, 409 conflict, 429 cap_reached). An AbortSignal stops the stream.
 */
export async function* refreshSummary(
  options: { clientDate?: string; signal?: AbortSignal; fetcher?: Fetcher } = {}
): AsyncGenerator<SummaryStreamEvent> {
  const stream = streamSse('/summary/refresh', {
    method: 'POST',
    body: { client_date: options.clientDate ?? localDate() },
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
    const event = toSummaryEvent(raw.event, data);
    if (event) yield event;
  }
}
