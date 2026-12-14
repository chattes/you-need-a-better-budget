// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IdbRepository, setSetting, getSetting, getOutbox, markOutboxSynced } from '$lib/storage/indexeddb';
import { FIRST_PUSH_KEY, LAST_REV_KEY, LAST_SYNC_KEY, syncNow } from '$lib/storage/sync';
import { HttpSyncClient, getHealth, PUSH_BATCH_SIZE } from '$lib/storage/http-sync';
import { NetworkError, type Fetcher } from '$lib/storage/api';
import type { Change } from '$lib/storage/repository';
import type { Account } from '$lib/domain/types';
import { account } from '../domain/fixtures';

const EPOCH = new Date(0).toISOString();
const SERVER_TIME = '2030-01-01T00:00:00.000Z';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Clears the outbox and sets the sync state. firstPush '' means "first run not done yet". */
async function resetSync(firstPush: '' | '1'): Promise<void> {
  await markOutboxSynced((await getOutbox()).map((e) => e.id));
  await setSetting(LAST_SYNC_KEY, EPOCH);
  await setSetting(LAST_REV_KEY, '0');
  await setSetting(FIRST_PUSH_KEY, firstPush);
}

/** Fake server: empty pulls unless `pages` is given; push answers with `status` for every change.
 * `serverRevs[i]` is the server_rev sent on page i (default 7). */
function fakeServer(options: {
  pages?: Array<{ changes: Change[]; next_cursor: string | null }>;
  serverRevs?: number[];
  status?: 'applied' | 'skipped' | 'invalid';
  pushed?: Change[];
  pushCalls?: number[];
  pullUrls?: string[];
} = {}): Fetcher {
  const pages = options.pages ?? [{ changes: [], next_cursor: null }];
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/sync/pull')) {
      options.pullUrls?.push(url);
      const cursor = new URL(url, 'http://x').searchParams.get('cursor');
      const index = cursor ? Number(cursor.replace('page', '')) : 0;
      const page = pages[index] ?? { changes: [], next_cursor: null };
      const serverRev = options.serverRevs?.[index] ?? 7;
      return json({ changes: page.changes, next_cursor: page.next_cursor, server_rev: serverRev });
    }
    if (url === '/api/sync/push' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { changes: Change[] };
      options.pushCalls?.push(body.changes.length);
      options.pushed?.push(...body.changes);
      return json({
        results: body.changes.map((c) => ({ entity: c.entity, id: c.id, status: options.status ?? 'applied' })),
        server_time: SERVER_TIME
      });
    }
    return json({ error: { code: 'not_found', message: 'No such API route.' } }, 404);
  }) as unknown as Fetcher;
}

describe('HttpSyncClient with a fake fetch', () => {
  it('pull follows next_cursor until it is null', async () => {
    await resetSync('1');
    const repo = new IdbRepository<Account>('accounts');
    const first = account({ name: 'Page one', updated_at: '2026-01-01T00:00:00.000Z' });
    const second = account({ name: 'Page two', updated_at: '2026-01-02T00:00:00.000Z' });
    const pullUrls: string[] = [];
    const fetcher = fakeServer({
      pullUrls,
      pages: [
        {
          changes: [{ entity: 'accounts', id: first.id, operation: 'upsert', updated_at: first.updated_at, data: first }],
          next_cursor: 'page1'
        },
        {
          changes: [{ entity: 'accounts', id: second.id, operation: 'upsert', updated_at: second.updated_at, data: second }],
          next_cursor: null
        }
      ]
    });

    const result = await syncNow(undefined, new HttpSyncClient(fetcher));
    expect(pullUrls).toHaveLength(2);
    expect(pullUrls[0]).toContain('/api/sync/pull?since_rev=0');
    expect(pullUrls[0]).toContain('limit=500');
    expect(pullUrls[1]).toContain('cursor=page1');
    expect(result.pulled).toBe(2);
    expect((await repo.getRaw(first.id))?.name).toBe('Page one');
    expect((await repo.getRaw(second.id))?.name).toBe('Page two');
  });

  it('push sends at most 500 changes per request and returns one result per change', async () => {
    const changes: Change[] = Array.from({ length: 1200 }, (_, i) => ({
      entity: 'tags',
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      operation: 'upsert',
      updated_at: '2026-01-01T00:00:00.000Z',
      data: { id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }
    }));
    const pushCalls: number[] = [];
    const page = await new HttpSyncClient(fakeServer({ pushCalls })).push('device-1', changes);

    expect(PUSH_BATCH_SIZE).toBe(500);
    expect(pushCalls).toEqual([500, 500, 200]);
    expect(page.results).toHaveLength(1200);
    expect(page.results[1199]?.id).toBe(changes[1199]?.id);
  });

  it('first sync pushes all local rows once, and the next sync pushes only the outbox', async () => {
    await resetSync('');
    const repo = new IdbRepository<Account>('accounts');
    const before = account({ name: 'Already here', updated_at: '2026-01-01T00:00:00.000Z' });
    await repo.applyRemote(before); // exists locally, not in the outbox
    const pushed: Change[] = [];
    const client = new HttpSyncClient(fakeServer({ pushed }));

    await syncNow(undefined, client);
    expect(pushed.filter((c) => c.id === before.id)).toHaveLength(1);
    expect(await getOutbox()).toHaveLength(0);

    pushed.length = 0;
    const later = account({ name: 'Added later' });
    await repo.upsert(later); // queues one outbox entry
    await syncNow(undefined, client);
    expect(pushed.map((c) => c.id)).toEqual([later.id]);
  });

  it('an invalid result keeps the outbox entry and adds one retry', async () => {
    await resetSync('1');
    const repo = new IdbRepository<Account>('accounts');
    const bad = account({ name: 'Bad money', balance: 0 });
    await repo.upsert(bad);

    const result = await syncNow(undefined, new HttpSyncClient(fakeServer({ status: 'invalid' })));
    expect(result.pushed).toBe(0);
    const left = await getOutbox();
    expect(left).toHaveLength(1);
    expect(left[0]?.id).toBeDefined();
    expect(left[0]?.retries).toBe(1);
  });

  it('a network error is not thrown: the sync reports offline', async () => {
    await resetSync('1');
    const down: Fetcher = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await syncNow(undefined, new HttpSyncClient(down));
    expect(result.outcome).toBe('offline');
    expect(result.pushed).toBe(0);
    await expect(getHealth(down)).rejects.toBeInstanceOf(NetworkError);
  });

  it('last_rev moves only after all pages, and to the first page server_rev', async () => {
    await resetSync('1');
    await setSetting(LAST_REV_KEY, '3');
    const pullUrls: string[] = [];
    const revDuringPage2: Array<string | null> = [];
    const server = fakeServer({
      pullUrls,
      serverRevs: [9, 11],
      pages: [
        { changes: [], next_cursor: 'page1' },
        { changes: [], next_cursor: null }
      ]
    });
    const fetcher: Fetcher = async (url, init) => {
      if (url.includes('cursor=page1')) revDuringPage2.push(await getSetting(LAST_REV_KEY));
      return server(url, init);
    };

    const result = await syncNow(undefined, new HttpSyncClient(fetcher));
    expect(result.outcome).toBe('synced');
    expect(pullUrls).toHaveLength(2);
    expect(pullUrls[0]).toContain('since_rev=3');
    expect(pullUrls[1]).toContain('since_rev=3');
    expect(revDuringPage2).toEqual(['3']);
    expect(await getSetting(LAST_REV_KEY)).toBe('9');
  });

  it('a failed page 2 leaves last_rev unchanged', async () => {
    await resetSync('1');
    await setSetting(LAST_REV_KEY, '3');
    const server = fakeServer({
      serverRevs: [9, 11],
      pages: [
        { changes: [], next_cursor: 'page1' },
        { changes: [], next_cursor: null }
      ]
    });
    const fetcher: Fetcher = async (url, init) => {
      if (url.includes('cursor=page1')) throw new TypeError('fetch failed');
      return server(url, init);
    };

    const result = await syncNow(undefined, new HttpSyncClient(fetcher));
    expect(result.outcome).toBe('offline');
    expect(await getSetting(LAST_REV_KEY)).toBe('3');
  });

  it('a network error mid-push keeps the outbox rows unsynced', async () => {
    await resetSync('1');
    const repo = new IdbRepository<Account>('accounts');
    await repo.upsert(account({ name: 'Keep me' }));
    expect(await getOutbox()).toHaveLength(1);

    const server = fakeServer();
    const fetcher: Fetcher = async (url, init) => {
      if (init?.method === 'POST') throw new TypeError('fetch failed');
      return server(url, init);
    };

    const result = await syncNow(undefined, new HttpSyncClient(fetcher));
    expect(result.outcome).toBe('offline');
    expect(result.pushed).toBe(0);
    const left = await getOutbox();
    expect(left).toHaveLength(1);
    expect(left[0]?.synced).toBe(false);
    expect(left[0]?.retries).toBe(0);
  });

  it('drops a change after 5 rejected tries and reports it', async () => {
    await resetSync('1');
    const repo = new IdbRepository<Account>('accounts');
    const bad = account({ name: 'Never accepted' });
    await repo.upsert(bad);
    const client = new HttpSyncClient(fakeServer({ status: 'invalid' }));

    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await syncNow(undefined, client);
      expect(result.dropped).toHaveLength(0);
    }
    const waiting = await getOutbox();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.retries).toBe(4);

    const fifth = await syncNow(undefined, client);
    expect(fifth.dropped).toEqual([expect.objectContaining({ entity: 'accounts', id: bad.id })]);
    expect(await getOutbox()).toHaveLength(0);
  });

  it('own change echoed back on the next pull: no new outbox entry, no conflict, no change', async () => {
    await resetSync('1');
    const repo = new IdbRepository<Account>('accounts');
    await repo.upsert(account({ name: 'Mine' }));
    const pushed: Change[] = [];
    await syncNow(undefined, new HttpSyncClient(fakeServer({ pushed })));
    const [sent] = pushed;
    if (!sent) throw new Error('nothing was pushed');
    expect(await getOutbox()).toHaveLength(0);

    // The server echoes exactly what was sent, with rev 5, on the next pull.
    const echo = { ...sent, rev: 8 };
    const onConflict = vi.fn();
    const result = await syncNow(
      onConflict,
      new HttpSyncClient(fakeServer({ pages: [{ changes: [echo], next_cursor: null }], serverRevs: [8] }))
    );
    expect(result.conflicts).toEqual([]);
    expect(onConflict).not.toHaveBeenCalled();
    expect(result.pulled).toBe(0);
    expect(result.pushed).toBe(0);
    expect(await getOutbox()).toHaveLength(0);
    expect(await getSetting(LAST_REV_KEY)).toBe('8');
    expect((await repo.getRaw(sent.id))?.name).toBe('Mine');
  });
});
