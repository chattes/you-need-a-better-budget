import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENTITY_NAMES } from '../db/entities.ts';
import { makeApp, makeTestDb, postJson, type TestDb } from './helpers.ts';

const DIST = '/nonexistent-dist-for-api-tests';
const BASE_MS = Date.UTC(2026, 0, 1);

function at(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function upsert(entity: string, id: string, updatedAt: string, data: Record<string, unknown> = {}) {
  return { entity, id, operation: 'upsert', data: { name: 'Synthetic', ...data }, updated_at: updatedAt };
}

function remove(entity: string, id: string, updatedAt: string) {
  return { entity, id, operation: 'delete', data: { deleted_at: updatedAt }, updated_at: updatedAt };
}

interface PushBody {
  results: { entity: string; id: string; status: string; reason?: string }[];
  server_time: string;
}

interface PullBody {
  changes: { entity: string; id: string; operation: string; rev: number }[];
  next_cursor: string | null;
  server_rev: number;
}

describe('sync routes', () => {
  let t: TestDb;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    t = makeTestDb();
    app = makeApp(t.db, DIST);
  });

  afterEach(() => {
    t.close();
  });

  async function push(changes: unknown[]): Promise<PushBody> {
    const res = await postJson(app, '/api/sync/push', { device_id: 'test-device', changes });
    expect(res.status).toBe(200);
    return (await res.json()) as PushBody;
  }

  /** query is '' or starts with '?', e.g. '?since_rev=2'. */
  async function pull(query: string): Promise<PullBody> {
    const res = await app.request(`/api/sync/pull${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as PullBody;
  }

  const counter = (): number =>
    Number(t.db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get()?.value);

  const rowRev = (table: string, id: string): number =>
    Number(t.db.prepare(`SELECT rev FROM ${table} WHERE id = ?`).get(id)?.rev);

  it('applies a new row, and a second identical push is skipped (idempotent)', async () => {
    const id = randomUUID();
    const change = upsert('accounts', id, at(1), { balance: 12345 });

    const first = await push([change]);
    expect(first.results[0]?.status).toBe('applied');

    const second = await push([change]);
    expect(second.results[0]?.status).toBe('skipped');

    const row = t.db.prepare('SELECT data, updated_at FROM accounts WHERE id = ?').get(id);
    expect(JSON.parse(String(row?.data))).toMatchObject({ balance: 12345, id, updated_at: at(1) });
    expect(row?.updated_at).toBe(at(1));
  });

  it('last write wins: newer applies, equal and older skip', async () => {
    const id = randomUUID();
    await push([upsert('goals', id, at(10), { name: 'first' })]);

    const newer = await push([upsert('goals', id, at(11), { name: 'newer' })]);
    expect(newer.results[0]?.status).toBe('applied');

    const equal = await push([upsert('goals', id, at(11), { name: 'equal' })]);
    expect(equal.results[0]?.status).toBe('skipped');

    const older = await push([upsert('goals', id, at(5), { name: 'older' })]);
    expect(older.results[0]?.status).toBe('skipped');

    const row = t.db.prepare('SELECT data FROM goals WHERE id = ?').get(id);
    expect(JSON.parse(String(row?.data)).name).toBe('newer');
  });

  it('a newer delete applies and keeps the row as a soft delete', async () => {
    const id = randomUUID();
    await push([upsert('tags', id, at(1))]);
    const result = await push([remove('tags', id, at(2))]);
    expect(result.results[0]?.status).toBe('applied');

    const row = t.db.prepare('SELECT deleted_at FROM tags WHERE id = ?').get(id);
    expect(row?.deleted_at).toBe(at(2));
  });

  it('an undelete (upsert with deleted_at null, newer) applies', async () => {
    const id = randomUUID();
    await push([upsert('payees', id, at(1))]);
    await push([remove('payees', id, at(2))]);

    const undelete = await push([upsert('payees', id, at(3), { deleted_at: null })]);
    expect(undelete.results[0]?.status).toBe('applied');

    const row = t.db.prepare('SELECT deleted_at FROM payees WHERE id = ?').get(id);
    expect(row?.deleted_at).toBeNull();
  });

  it('reports invalid changes with a reason, and still applies valid changes in the same batch', async () => {
    const badMoney = randomUUID();
    const badTime = randomUUID();
    const good = randomUUID();

    const result = await push([
      upsert('transactions', badMoney, at(1), { amount: 12.5 }),
      upsert('transactions', badTime, 'not-a-date', { amount: 100 }),
      upsert('transactions', good, at(1), { amount: -2500 }),
    ]);

    expect(result.results.map((r) => r.status)).toEqual(['invalid', 'invalid', 'applied']);
    expect(result.results[0]?.reason).toContain('amount');
    expect(result.results[1]?.reason).toContain('updated_at');

    const count = t.db.prepare('SELECT COUNT(*) AS n FROM transactions').get();
    expect(Number(count?.n)).toBe(1);
  });

  it('refuses an unknown entity name and a delete without deleted_at', async () => {
    const result = await push([
      { entity: 'users', id: randomUUID(), operation: 'upsert', data: {}, updated_at: at(1) },
      { entity: 'accounts', id: randomUUID(), operation: 'delete', data: {}, updated_at: at(1) },
    ]);
    expect(result.results.map((r) => r.status)).toEqual(['invalid', 'invalid']);
    expect(result.results[1]?.reason).toBe('A delete needs deleted_at.');
  });

  it('rejects a malformed push body with 400', async () => {
    const res = await postJson(app, '/api/sync/push', { changes: [] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('invalid_input');
  });

  it('pages 1,200 rows with limit 500 into 3 pages with no duplicates and no gaps', async () => {
    const ids: string[] = [];
    for (let batch = 0; batch < 3; batch++) {
      const changes = [];
      for (let i = batch * 400; i < (batch + 1) * 400; i++) {
        const id = randomUUID();
        ids.push(id);
        changes.push(upsert('tags', id, at(i), { name: `tag ${i}` }));
      }
      await push(changes);
    }

    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    do {
      const query = `/api/sync/pull?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await app.request(query);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { changes: { id: string }[]; next_cursor: string | null };
      pageSizes.push(body.changes.length);
      seen.push(...body.changes.map((c) => c.id));
      cursor = body.next_cursor;
    } while (cursor);

    expect(pageSizes).toEqual([500, 500, 200]);
    expect(seen).toHaveLength(1200);
    expect(new Set(seen).size).toBe(1200);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  it('pages 1,200 rows with same updated_at across all 12 entities into 3 pages with no duplicates and no missing ids', async () => {
    const timestamp = at(100);
    const expectedPairs = new Set<string>();
    const allChanges: unknown[] = [];
    
    for (const entity of ENTITY_NAMES) {
      for (let i = 0; i < 100; i++) {
        const id = randomUUID();
        expectedPairs.add(`${entity}:${id}`);
        allChanges.push(upsert(entity, id, timestamp, { name: `${entity} ${i}` }));
      }
    }

    // Push in batches of 500 (MAX_PUSH_CHANGES)
    for (let i = 0; i < allChanges.length; i += 500) {
      await push(allChanges.slice(i, i + 500));
    }

    const seenPairs = new Set<string>();
    const pageSizes: number[] = [];
    let cursor: string | null = null;
    let totalFetched = 0;

    do {
      const query = `/api/sync/pull?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await app.request(query);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { changes: { entity: string; id: string }[]; next_cursor: string | null };
      pageSizes.push(body.changes.length);
      totalFetched += body.changes.length;
      for (const change of body.changes) {
        const pair = `${change.entity}:${change.id}`;
        expect(seenPairs.has(pair)).toBe(false);
        seenPairs.add(pair);
      }
      cursor = body.next_cursor;
    } while (cursor);

    expect(pageSizes).toHaveLength(3);
    expect(totalFetched).toBe(1200);
    expect(seenPairs.size).toBe(1200);
    expect(seenPairs).toEqual(expectedPairs);
  });

  it('pull returns deletes as operation "delete" and honours since_rev', async () => {
    const keep = randomUUID();
    const gone = randomUUID();
    await push([upsert('rules', keep, at(1)), upsert('rules', gone, at(1))]); // revs 1, 2
    await push([remove('rules', gone, at(5))]); // rev 3

    const all = await pull('');
    const deleted = all.changes.find((c) => c.id === gone);
    expect(deleted?.operation).toBe('delete');
    expect(all.changes.find((c) => c.id === keep)?.operation).toBe('upsert');
    expect(all.server_rev).toBe(3);

    const fromTwo = await pull('?since_rev=2');
    expect(fromTwo.changes.map((c) => c.id)).toEqual([gone]);
    expect(fromTwo.changes[0]?.operation).toBe('delete');

    await push([upsert('rules', keep, at(6), { name: 'edited' })]); // rev 4
    const fromServerRev = await pull(`?since_rev=${all.server_rev}`);
    expect(fromServerRev.changes.map((c) => c.id)).toEqual([keep]);
  });

  it('since_rev returns a late write with an old updated_at that a timestamp cursor would miss', async () => {
    const early = randomUUID();
    await push([upsert('goals', early, '2025-06-01T00:00:00.000Z')]);
    const seen = await pull('?since_rev=0');
    expect(seen.changes.map((c) => c.id)).toEqual([early]);

    // Device C was offline. It now pushes an edit stamped in 2020.
    const late = randomUUID();
    const lateStamp = '2020-01-01T00:00:00.000Z';
    const result = await push([upsert('goals', late, lateStamp)]);
    expect(result.results[0]?.status).toBe('applied');

    // The old timestamp cursor (updated_at > last seen time) would skip it.
    expect(lateStamp > '2025-06-01T00:00:00.000Z').toBe(false);

    const after = await pull(`?since_rev=${seen.server_rev}`);
    expect(after.changes.map((c) => c.id)).toEqual([late]);
  });

  it('pull refuses a limit above 1000, a bad cursor, and a bad since_rev', async () => {
    expect((await app.request('/api/sync/pull?limit=1001')).status).toBe(400);
    expect((await app.request('/api/sync/pull?cursor=%%%')).status).toBe(400);
    expect((await app.request('/api/sync/pull?since_rev=-1')).status).toBe(400);
    expect((await app.request('/api/sync/pull?since_rev=abc')).status).toBe(400);
  });

  it('rev goes up by one per applied write, and a skipped write leaves rev alone', async () => {
    const id = randomUUID();
    const change = upsert('accounts', id, at(1), { balance: 1 });
    expect(counter()).toBe(0);

    await push([change]);
    expect(counter()).toBe(1);
    expect(rowRev('accounts', id)).toBe(1);

    await push([change]); // identical, so skipped
    expect(counter()).toBe(1);
    expect(rowRev('accounts', id)).toBe(1);

    await push([upsert('accounts', id, at(2), { balance: 2 })]); // newer, so applied
    expect(counter()).toBe(2);
    expect(rowRev('accounts', id)).toBe(2);
  });

  it('a batch with one applied and one skipped change bumps rev once', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await push([upsert('tags', a, at(1))]);
    await push([upsert('tags', a, at(1)), upsert('tags', b, at(1))]); // a skipped, b applied
    expect(counter()).toBe(2);
    expect(rowRev('tags', a)).toBe(1);
    expect(rowRev('tags', b)).toBe(2);
  });
});
