// @vitest-environment node
// Checks for public/sw.js, the service worker. It runs here against a fake ServiceWorkerGlobalScope.
// The rule that matters most: /api/* answers must never come from the cache (a stale answer hid imported rows).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: FakeEvent) => void;
interface FakeEvent {
  request: { url: string; method: string; mode: string };
  respondWith: ReturnType<typeof vi.fn>;
  waitUntil: ReturnType<typeof vi.fn>;
}
interface FakeResponse {
  ok: boolean;
  status: number;
  type: string;
  headers: Headers;
  clone: () => FakeResponse;
}

const ORIGIN = 'http://127.0.0.1:8803';
const SW_SOURCE = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');

function response(over: Partial<FakeResponse> & { cacheControl?: string } = {}): FakeResponse {
  const headers = new Headers(over.cacheControl ? { 'Cache-Control': over.cacheControl } : {});
  const res: FakeResponse = {
    ok: over.ok ?? true,
    status: over.status ?? 200,
    type: over.type ?? 'basic',
    headers,
    clone: () => res,
  };
  return res;
}

/** Loads public/sw.js with fake globals and returns the handlers it registered. */
function loadWorker(opts: {
  cacheKeys?: string[];
  cachedUrls?: Record<string, FakeResponse>;
  network?: (url: string) => FakeResponse | Promise<FakeResponse>;
}) {
  const handlers: Record<string, Handler> = {};
  const cacheStore = new Map<string, Map<string, FakeResponse>>();
  const putCalls: Array<{ cache: string; url: string; res: FakeResponse }> = [];
  const deleted: string[] = [];

  const openCache = (name: string) => {
    if (!cacheStore.has(name)) cacheStore.set(name, new Map());
    const store = cacheStore.get(name)!;
    return {
      addAll: vi.fn(async () => undefined),
      put: vi.fn(async (req: { url: string }, res: FakeResponse) => {
        putCalls.push({ cache: name, url: req.url, res });
        store.set(req.url, res);
      }),
    };
  };
  // Seed the cache with what the caller passes, under the old or new cache name.
  for (const [url, res] of Object.entries(opts.cachedUrls ?? {})) {
    openCache('ynbb-v2');
    cacheStore.get('ynbb-v2')!.set(url, res);
  }

  const fakeSelf = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: Handler) => {
      handlers[type] = fn;
    },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
  };
  const fakeCaches = {
    open: vi.fn(async (name: string) => openCache(name)),
    keys: vi.fn(async () => opts.cacheKeys ?? []),
    delete: vi.fn(async (name: string) => {
      deleted.push(name);
      return true;
    }),
    match: vi.fn(async (req: string | { url: string }) => {
      // Like the browser: a plain path such as '/index.html' is resolved against the origin.
      const url = new URL(typeof req === 'string' ? req : req.url, ORIGIN).href;
      for (const store of cacheStore.values()) {
        const hit = store.get(url);
        if (hit) return hit;
      }
      return undefined;
    }),
  };
  const fakeFetch = vi.fn(async (req: { url: string }) => {
    if (!opts.network) throw new TypeError('offline');
    return opts.network(req.url);
  });

  // Run the real file text with the fake globals in scope.
  new Function('self', 'caches', 'fetch', 'URL', SW_SOURCE)(fakeSelf, fakeCaches, fakeFetch, URL);

  return { handlers, fakeSelf, fakeCaches, fakeFetch, putCalls, deleted, cacheStore };
}

function fetchEvent(url: string, method = 'GET', mode = 'cors'): FakeEvent {
  return {
    request: { url: `${ORIGIN}${url}`, method, mode },
    respondWith: vi.fn(),
    waitUntil: vi.fn(),
  };
}

/** Calls the registered handler; fails the test if the worker did not register it. */
function fire(handlers: Record<string, Handler>, type: string, event: FakeEvent): void {
  const handler = handlers[type];
  if (!handler) throw new Error(`no ${type} handler registered`);
  handler(event);
}

/** The first value passed to respondWith / waitUntil, as a promise to await. */
function firstArg(spy: ReturnType<typeof vi.fn>): unknown {
  return spy.mock.calls[0]?.[0];
}

/** Lets pending promises (such as cache.put inside the handler) finish. */
async function settle() {
  await new Promise((r) => setTimeout(r, 0));
}

describe('public/sw.js', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not handle /api/sync/pull for GET or POST (no respondWith call)', () => {
    const { handlers } = loadWorker({ network: () => response() });
    for (const method of ['GET', 'POST']) {
      const event = fetchEvent('/api/sync/pull?since_rev=0', method);
      fire(handlers, 'fetch', event);
      expect(event.respondWith).not.toHaveBeenCalled();
    }
  });

  it('does not handle any /api/ path, whatever the method', () => {
    const { handlers } = loadWorker({ network: () => response() });
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const event = fetchEvent('/api/import/batches', method);
      fire(handlers, 'fetch', event);
      expect(event.respondWith).not.toHaveBeenCalled();
    }
  });

  it('caches /assets/x.js (cache first, saved after a network answer)', async () => {
    const { handlers, fakeFetch, putCalls } = loadWorker({ network: () => response() });
    const event = fetchEvent('/assets/x.js');
    fire(handlers, 'fetch', event);
    expect(event.respondWith).toHaveBeenCalledTimes(1);
    const answer = (await firstArg(event.respondWith)) as FakeResponse;
    expect(answer.ok).toBe(true);
    await settle();
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(putCalls.map((c) => [c.cache, c.url])).toEqual([['ynbb-v2', `${ORIGIN}/assets/x.js`]]);
  });

  it('caches the logo and icons the shell shows (cache first, so they load offline)', async () => {
    const { handlers, fakeFetch, putCalls } = loadWorker({ network: () => response() });
    const event = fetchEvent('/logo.svg', 'GET', 'no-cors');
    fire(handlers, 'fetch', event);
    expect(event.respondWith).toHaveBeenCalledTimes(1);
    await firstArg(event.respondWith);
    await settle();
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(putCalls.map((c) => [c.cache, c.url])).toEqual([['ynbb-v2', `${ORIGIN}/logo.svg`]]);
  });

  it('serves the logo from the cache when the network is down', async () => {
    const logo = response();
    const { handlers, fakeFetch } = loadWorker({
      network: undefined,
      cachedUrls: { [`${ORIGIN}/logo.svg`]: logo },
    });
    const event = fetchEvent('/logo.svg', 'GET', 'no-cors');
    fire(handlers, 'fetch', event);
    expect(await firstArg(event.respondWith)).toBe(logo);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('install lists the logo and icons with the shell files', () => {
    // The install step passes SHELL + STATIC to cache.addAll. Checked in the source text.
    expect(SW_SOURCE).toMatch(/const STATIC = \[[^\]]*'\/logo\.svg'/);
    expect(SW_SOURCE).toMatch(/const STATIC = \[[^\]]*'\/icons\/icon-192\.svg'/);
  });

  it('falls back to /index.html when a navigation is offline', async () => {
    const shell = response();
    const { handlers, fakeCaches } = loadWorker({
      network: undefined,
      cachedUrls: { [`${ORIGIN}/index.html`]: shell },
    });
    const event = fetchEvent('/some/page', 'GET', 'navigate');
    fire(handlers, 'fetch', event);
    expect(event.respondWith).toHaveBeenCalledTimes(1);
    const answer = await firstArg(event.respondWith);
    expect(answer).toBe(shell);
    expect(fakeCaches.match).toHaveBeenCalledWith('/index.html');
  });

  it('never saves a non-OK response', async () => {
    const { handlers, putCalls } = loadWorker({ network: () => response({ ok: false, status: 500 }) });
    const event = fetchEvent('/assets/broken.js');
    fire(handlers, 'fetch', event);
    await firstArg(event.respondWith);
    await settle();
    expect(putCalls).toEqual([]);
  });

  it('never saves an opaque response', async () => {
    const { handlers, putCalls } = loadWorker({
      network: () => response({ ok: false, status: 0, type: 'opaque' }),
    });
    const event = fetchEvent('/assets/opaque.js');
    fire(handlers, 'fetch', event);
    await firstArg(event.respondWith);
    await settle();
    expect(putCalls).toEqual([]);
  });

  it('never saves a response that says Cache-Control: no-store', async () => {
    const { handlers, putCalls } = loadWorker({
      network: () => response({ cacheControl: 'no-store' }),
    });
    const event = fetchEvent('/assets/private.js');
    fire(handlers, 'fetch', event);
    await firstArg(event.respondWith);
    await settle();
    expect(putCalls).toEqual([]);
  });

  it('activate deletes the old ynbb-v1 cache and keeps ynbb-v2', async () => {
    const { handlers, deleted } = loadWorker({ cacheKeys: ['ynbb-v1', 'ynbb-v2'] });
    const event = fetchEvent('/');
    fire(handlers, 'activate', event);
    await firstArg(event.waitUntil);
    expect(deleted).toEqual(['ynbb-v1']);
  });
});
