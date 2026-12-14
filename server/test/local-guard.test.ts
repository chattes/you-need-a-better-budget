import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { isMultipartRoute, localGuard, parseAllowedHosts } from '../middleware/local-guard.ts';
import { makeApp, makeTestDb, TEST_KEK, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const JSON_TYPE = { 'content-type': 'application/json' };
const PUSH_BODY = JSON.stringify({ device_id: 'device-1', changes: [] });

function countAccounts(t: TestDb): number {
  return Number(t.db.prepare('SELECT COUNT(*) AS n FROM accounts').get()?.n);
}

describe('Host allow-list', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    t = makeTestDb();
    app = makeApp(t.db, DIST);
  });

  afterEach(() => {
    t.close();
  });

  it.each(['127.0.0.1:8787', '127.0.0.1', 'localhost', 'localhost:5173', '[::1]:8080', 'LOCALHOST:8787'])(
    'allows Host %s',
    async (host) => {
      const res = await app.request('/api/health', { headers: { host } });
      expect(res.status).toBe(200);
    },
  );

  it.each([
    ['another name', 'evil.example'],
    ['another name with a port', 'evil.example:8787'],
    ['a name that starts with a loopback name', 'localhost.evil.example'],
    ['a DNS name that points at 127.0.0.1', '127.0.0.1.nip.io'],
    ['a trailing dot', 'localhost.'],
    ['an empty Host', ''],
    ['a bad port', 'localhost:port'],
    ['an IPv6 address without brackets', '::1'],
    ['a broken IPv6 address', '[::1'],
  ])('refuses Host with %s with 403 forbidden_host', async (_label, host) => {
    const res = await app.request('/api/health', { headers: { host } });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('forbidden_host');
  });

  it('guards the state and sync routes too, not only health', async () => {
    expect((await app.request('/api/state', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await app.request('/api/sync/pull', { headers: { host: 'evil.example' } })).status).toBe(403);
  });

  it('allows names from ALLOWED_HOSTS and still refuses others', async () => {
    const lan = createApp({ db: t.db, distDir: DIST, authRequired: false, kek: TEST_KEK, allowedHosts: ['ynbb.lan'] });
    expect((await lan.request('/api/health', { headers: { host: 'ynbb.lan:8787' } })).status).toBe(200);
    expect((await lan.request('/api/health', { headers: { host: 'other.lan' } })).status).toBe(403);
    expect((await lan.request('/api/health', { headers: { host: '127.0.0.1:8787' } })).status).toBe(200);
  });
});

describe('Origin check on writes', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    t = makeTestDb();
    app = makeApp(t.db, DIST);
  });

  afterEach(() => {
    t.close();
  });

  it.each([
    ['null', 'null'],
    ['another web page', 'https://evil.example'],
    ['a non-web scheme', 'ftp://localhost'],
    ['an empty value', ''],
    ['a user name that hides the real host', 'http://localhost@evil.example'],
  ])('refuses a POST with Origin %s with 403 forbidden_origin, and writes nothing', async (_label, origin) => {
    const res = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { ...JSON_TYPE, origin },
      body: PUSH_BODY,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('forbidden_origin');
    expect(countAccounts(t)).toBe(0);
  });

  it('allows a POST whose Origin is a loopback address on any port', async () => {
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:8787', 'http://[::1]:8080']) {
      const res = await app.request('/api/sync/push', {
        method: 'POST',
        headers: { ...JSON_TYPE, origin },
        body: PUSH_BODY,
      });
      expect(res.status).not.toBe(403);
    }
  });

  it('does not block a GET from another origin (no CORS is given, so the browser cannot read it either)', async () => {
    const res = await app.request('/api/health', { headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('Content-Type rule on writes with a body', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    t = makeTestDb();
    app = makeApp(t.db, DIST);
  });

  afterEach(() => {
    t.close();
  });

  it('answers 415 for a text/plain POST to /api/sync/push, and writes nothing', async () => {
    const res = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: PUSH_BODY,
    });
    expect(res.status).toBe(415);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('unsupported_media_type');
    expect(countAccounts(t)).toBe(0);
  });

  it('answers 415 for a form-encoded PUT to /api/settings/ui_prefs', async () => {
    const res = await app.request('/api/settings/ui_prefs', {
      method: 'PUT',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'value=x',
    });
    expect(res.status).toBe(415);
  });

  it('accepts application/json with charset=utf-8', async () => {
    const res = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: PUSH_BODY,
    });
    expect(res.status).toBe(200);
  });

  it('does not check Content-Type when there is no body (DELETE and an empty POST)', async () => {
    expect((await app.request('/api/llm/config', { method: 'DELETE' })).status).toBe(200);
    expect((await app.request('/api/llm/test', { method: 'POST' })).status).toBe(409);
  });

  it('checks GET-only routes not at all', async () => {
    expect((await app.request('/api/state', { headers: { 'content-type': 'text/plain' } })).status).toBe(200);
  });
});

describe('multipart exception', () => {
  it('lists only POST /api/import/batches as a multipart route', () => {
    expect(isMultipartRoute('POST', '/api/import/batches')).toBe(true);
    expect(isMultipartRoute('PUT', '/api/import/batches')).toBe(false);
    expect(isMultipartRoute('POST', '/api/sync/push')).toBe(false);
    expect(isMultipartRoute('POST', '/api/import/batches/extra')).toBe(false);
  });

  it('lets multipart through on the import upload route only, and still applies the Host and Origin rules', async () => {
    // A fake route at the listed path, so this test does not depend on the import feature.
    const mini = new Hono();
    mini.use('/api/*', localGuard());
    mini.post('/api/import/batches', (c) => c.json({ ok: true }));
    mini.post('/api/other', (c) => c.json({ ok: true }));
    // Encodes a real multipart body with its boundary and length, as a browser upload sends it.
    const multipart = async (path: string, extra: Record<string, string> = {}) => {
      const data = new FormData();
      data.set('file', new Blob(['date,amount\n2026-12-01,5\n']), 'statement.csv');
      const encoded = new Response(data);
      const bytes = new Uint8Array(await encoded.arrayBuffer());
      return mini.request(path, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:8787',
          'content-type': encoded.headers.get('content-type') ?? '',
          'content-length': String(bytes.byteLength),
          ...extra,
        },
        body: bytes,
      });
    };

    expect((await multipart('/api/import/batches')).status).toBe(200);
    expect((await multipart('/api/other')).status).toBe(415);
    expect((await multipart('/api/import/batches', { origin: 'https://evil.example' })).status).toBe(403);
  });
});

describe('response headers on /api', () => {
  it('sends Cross-Origin-Resource-Policy and Cache-Control on answers, including refusals', async () => {
    const t = makeTestDb();
    try {
      const app = makeApp(t.db, DIST);
      const ok = await app.request('/api/health');
      expect(ok.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(ok.headers.get('cache-control')).toBe('no-store');

      const refused = await app.request('/api/health', { headers: { host: 'evil.example' } });
      expect(refused.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(refused.headers.get('cache-control')).toBe('no-store');
    } finally {
      t.close();
    }
  });
});

describe('parseAllowedHosts', () => {
  it('returns names in lower case with ports removed, and [] for empty input', () => {
    expect(parseAllowedHosts('Ynbb.LAN:8787, [::1]')).toEqual(['ynbb.lan', '[::1]']);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});
