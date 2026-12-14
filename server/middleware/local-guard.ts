import type { Context, MiddlewareHandler } from 'hono';

/** Host names that always pass the Host check, on any port. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;

/**
 * Routes that may take multipart/form-data as well as JSON. Keep this list short.
 * Only the listed method and path get the multipart exception. The Origin check still applies to them.
 */
export const MULTIPART_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/api\/import\/batches$/ },
];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Reads the name part of a Host value ("name" or "name:port").
 * Returns the lowercase name, or null when the value is not a plain host name or IP address.
 */
export function hostNameOf(hostHeader: string): string | null {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader.trim().toLowerCase());
  return match ? (match[1] ?? null) : null;
}

/** Reads ALLOWED_HOSTS: a comma list of host names. The port is ignored. Throws on a bad entry. */
export function parseAllowedHosts(text: string | undefined): string[] {
  if (text === undefined) return [];
  return text
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const name = hostNameOf(entry);
      if (name === null) {
        throw new Error('ALLOWED_HOSTS must be a comma list of host names, such as ynbb.lan.');
      }
      return name;
    });
}

/** True when the route may take multipart/form-data. */
export function isMultipartRoute(method: string, path: string): boolean {
  return MULTIPART_ROUTES.some((route) => route.method === method && route.path.test(path));
}

/** JSON only: application/json, with no parameter except charset=utf-8. */
function isJsonContentType(value: string): boolean {
  const [type = '', ...params] = value.split(';').map((part) => part.trim().toLowerCase());
  if (type !== 'application/json') return false;
  return params.every((param) => param.replace(/"/g, '') === 'charset=utf-8');
}

function isMultipartContentType(value: string): boolean {
  const type = (value.split(';')[0] ?? '').trim().toLowerCase();
  return type === 'multipart/form-data';
}

/** True when the request carries a body: a Transfer-Encoding header, or a Content-Length above 0. */
function hasBody(c: Context): boolean {
  if (c.req.header('transfer-encoding') !== undefined) return true;
  const length = (c.req.header('content-length') ?? '').trim();
  return length !== '' && length !== '0';
}

/** An Origin must be an http or https URL whose host is allowed. "null" and bad text fail. */
function originAllowed(origin: string, allowed: ReadonlySet<string>): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return allowed.has(url.hostname);
}

function refuse(c: Context, status: 403 | 415, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

export interface LocalGuardOptions {
  /** Extra host names from ALLOWED_HOSTS. Loopback names are always allowed. */
  allowedHosts?: readonly string[];
}

/**
 * Guard for every /api/* route. Runs before any handler.
 * - Host must be 127.0.0.1, localhost or [::1] (any port), or an ALLOWED_HOSTS name. Else 403.
 * - On POST, PUT, PATCH and DELETE, an Origin header must be allowed too. Else 403.
 * - On those methods with a body, Content-Type must be JSON (multipart only on MULTIPART_ROUTES). Else 415.
 * It also sends headers that stop cross-site reads and caching of API answers.
 */
export function localGuard(options: LocalGuardOptions = {}): MiddlewareHandler {
  const allowed = new Set<string>([...LOOPBACK_HOSTS, ...(options.allowedHosts ?? [])]);

  return async (c, next) => {
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('Cache-Control', 'no-store');

    const host = c.req.header('host');
    const hostName = host === undefined ? null : hostNameOf(host);
    if (hostName === null || !allowed.has(hostName)) {
      return refuse(
        c,
        403,
        'forbidden_host',
        'This address is not allowed. Open the app at 127.0.0.1 or localhost, or add the address to ALLOWED_HOSTS.',
      );
    }

    const method = c.req.method;
    if (!SAFE_METHODS.has(method)) {
      const origin = c.req.header('origin');
      if (origin !== undefined && !originAllowed(origin, allowed)) {
        return refuse(c, 403, 'forbidden_origin', 'This web page is not allowed to change the budget.');
      }
    }

    if (BODY_METHODS.has(method) && hasBody(c)) {
      const contentType = c.req.header('content-type') ?? '';
      const multipartOk = isMultipartRoute(method, c.req.path) && isMultipartContentType(contentType);
      if (!multipartOk && !isJsonContentType(contentType)) {
        return refuse(c, 415, 'unsupported_media_type', 'Send the request body as JSON (Content-Type: application/json).');
      }
    }

    return next();
  };
}
