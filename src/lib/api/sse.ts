// Server-sent events over fetch. EventSource cannot send POST, so this reads the body stream by hand.
// Generic on purpose: the import categorise stream uses it now, the chat stream will use it later.
import { ApiError, NetworkError, type Fetcher } from '$lib/storage/api';

export interface SseEvent {
  /** From the `event:` line. "message" when the event had none. */
  event: string;
  /** Data lines joined with "\n". */
  data: string;
}

/**
 * Turns a text stream into events. Accepts any chunk boundaries, LF, CRLF or CR line ends,
 * multi-line data, and comment lines (starting with ":"). An event with no data is not sent.
 */
export class SseParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];

  /** Feed the next piece of text. Returns the events that finished inside it. */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      // A lone CR at the very end may be the first half of CRLF. Wait for the next chunk.
      if (ch === '\r' && i === this.buffer.length - 1) break;
      const line = this.buffer.slice(start, i);
      if (ch === '\r' && this.buffer[i + 1] === '\n') i++;
      start = i + 1;
      const done = this.handleLine(line);
      if (done) out.push(done);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** Call once at the end of the stream. A CR held back at the very end counts as a line end. */
  finish(): SseEvent[] {
    return this.buffer.endsWith('\r') ? this.push('\n') : [];
  }

  private handleLine(line: string): SseEvent | null {
    if (line === '') {
      if (this.dataLines.length === 0) {
        this.eventName = '';
        return null;
      }
      const event = { event: this.eventName || 'message', data: this.dataLines.join('\n') };
      this.eventName = '';
      this.dataLines = [];
      return event;
    }
    if (line.startsWith(':')) return null; // comment
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
    return null;
  }
}

export interface StreamOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  fetcher?: Fetcher;
}

/**
 * POSTs (or GETs) to /api and yields each SSE event as it arrives.
 * Throws ApiError with the server's code and message when the answer is not 2xx.
 * Throws NetworkError when the server cannot be reached. An AbortSignal stops the stream with an AbortError.
 */
export async function* streamSse(path: string, options: StreamOptions = {}): AsyncGenerator<SseEvent> {
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  const init: RequestInit = { method: options.method ?? 'POST', headers, signal: options.signal };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetcher(`/api${path}`, init);
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new NetworkError();
  }

  if (!res.ok) throw await errorFrom(res);
  if (!res.body) throw new ApiError(res.status, 'bad_response', 'Server sent an unexpected answer.');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const event of parser.push(decoder.decode(value, { stream: true }))) yield event;
    }
    for (const event of parser.push(decoder.decode())) yield event;
    for (const event of parser.finish()) yield event;
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new NetworkError('The connection was lost.');
  } finally {
    // Stops the download when the caller stops early (break, abort). No-op once the stream is finished.
    reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Same error mapping as apiJson: the server's { error: { code, message } } body, or a generic message. */
async function errorFrom(res: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof err?.code === 'string' ? err.code : 'http_error';
  const message = typeof err?.message === 'string' ? err.message : `Server answered ${res.status}.`;
  return new ApiError(res.status, code, message);
}
