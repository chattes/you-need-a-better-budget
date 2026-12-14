// Small fetch wrapper for the YNBB server (same origin, /api).
// Throws ApiError when the server answers with an error, and NetworkError when it cannot be reached.

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** The server answered, but with an error. `code` and `message` come from the server's error body. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The request never got an answer (server down, offline, blocked). */
export class NetworkError extends Error {
  constructor(message = 'Server not reachable.') {
    super(message);
    this.name = 'NetworkError';
  }
}

const defaultFetcher: Fetcher = (input, init) => fetch(input, init);

export async function apiJson<T>(
  path: string,
  init: RequestInit = {},
  fetcher: Fetcher = defaultFetcher
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  // FormData sets its own multipart content type (with boundary). Never override it.
  if (init.body !== undefined && !(init.body instanceof FormData)) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetcher(`/api${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
  } catch {
    throw new NetworkError();
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) {
    const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof err?.code === 'string' ? err.code : 'http_error';
    const message = typeof err?.message === 'string' ? err.message : `Server answered ${res.status}.`;
    throw new ApiError(res.status, code, message);
  }

  if (typeof body !== 'object' || body === null) {
    throw new ApiError(res.status, 'bad_response', 'Server sent an unexpected answer.');
  }
  return body as T;
}
