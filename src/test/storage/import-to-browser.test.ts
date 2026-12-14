// @vitest-environment node
// End to end: server import commit -> /api/sync/pull -> real client merge (syncNow) -> repo reads as the stores do.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, type TestDb } from '../../../server/test/helpers.ts';
import { textUpload } from '../../../server/test/import-helpers.ts';
import { createBatch } from '../../../server/import/pipeline.ts';
import { commitBatch } from '../../../server/import/commit.ts';
import { DEFAULT_CAPS } from '../../../server/import/caps.ts';
import { IdbRepository, setSetting, getOutbox, markOutboxSynced } from '$lib/storage/indexeddb';
import { FIRST_PUSH_KEY, LAST_REV_KEY, LAST_SYNC_KEY, syncNow } from '$lib/storage/sync';
import { HttpSyncClient } from '$lib/storage/http-sync';
import type { Fetcher } from '$lib/storage/api';
import type { Account, Transaction } from '$lib/domain/types';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-03-10T12:00:00.000Z');
const EPOCH = new Date(0).toISOString();
const DIST = '/nonexistent-dist-for-api-tests';

const CSV = [
  'Date,Description,Amount',
  '2026-03-01,CARD PAYMENT THANK YOU,-450.00',
  '2026-03-03,GROCERY MART SYNTH,-87.31',
  '2026-03-05,PAYROLL SYNTH CO,2000.00'
].join('\n');

let t: TestDb;
let db: DatabaseSync;

beforeEach(async () => {
  t = makeTestDb();
  db = t.db;

  // Fresh browser state: empty outbox, no pull yet, first push already done.
  await markOutboxSynced((await getOutbox()).map((e) => e.id));
  await setSetting(LAST_SYNC_KEY, EPOCH);
  await setSetting(LAST_REV_KEY, '0');
  await setSetting(FIRST_PUSH_KEY, '1');
});

afterEach(() => t.close());

/** Imports the CSV on the server, the same way the Import page does: create batch, approve all, commit. */
async function importOnServer(): Promise<void> {
  const r = await createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, [textUpload('bank.csv', CSV)], ACCOUNT);
  db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(r.id);
  commitBatch(db, r.id, {}, NOW);
}

/**
 * Same rule as public/sw.js in the browser: a GET that is already in the cache is answered from
 * the cache, matched by full URL. The first answer for a URL is kept.
 */
function serviceWorkerFetcher(app: ReturnType<typeof makeApp>): Fetcher {
  const cache = new Map<string, string>();
  return async (url, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET' && cache.has(url)) return new Response(cache.get(url), { headers: { 'Content-Type': 'application/json' } }); new Response(cache.get(url), { headers: { 'Content-Type': 'application/json' } });
    const res = await app.request(url, init);
    if (method === 'GET' && res.ok) cache.set(url, await res.clone().text());
    return res;
  };
}

describe('server import reaches the browser', () => {
  it('browser-made account, then import, then sync: transactions and balance reach IndexedDB', async () => {
    const app = makeApp(db, DIST);
    const client = new HttpSyncClient(serviceWorkerFetcher(app));
    // Browser side: Household created in the app (queued), then "Sync now" pushes it.
    // The first pull happens before the push, with since_rev=0, as in the app.
    await new IdbRepository<Account>('accounts').upsert({
      id: ACCOUNT, name: 'Household', type: 'chequing', balance: 0, currency: 'CAD', is_budget_account: true,
      is_closed: false, sort_order: 0, created_at: '2026-03-09T10:00:00.000Z', updated_at: '2026-03-09T10:00:00.000Z',
      device_id: 'browser-1', deleted_at: null
    } as Account);
    await setSetting(FIRST_PUSH_KEY, '1');
    expect((await syncNow(undefined, client)).pushed).toBe(1);
    await importOnServer();

    // Server side: rows are there.
    const serverTx = db.prepare('SELECT COUNT(*) AS n FROM transactions').get();
    expect(Number(serverTx?.n)).toBe(3);

    // Browser side: the post-commit "Sync now" (the import page calls the same syncNow).
    const result = await syncNow(undefined, client);
    expect(result.outcome).toBe('synced');

    // Read the way the stores do (IdbRepository.getAll, then sort by date desc).
    const transactions = (await new IdbRepository<Transaction>('transactions').getAll()).sort((a, b) =>
      b.date.localeCompare(a.date)
    );
    expect(transactions.map((x) => [x.date, x.amount])).toEqual([
      ['2026-03-05', 200000],
      ['2026-03-03', -8731],
      ['2026-03-01', -45000]
    ]);

    const accounts = await new IdbRepository<Account>('accounts').getAll();
    expect(accounts.find((a) => a.id === ACCOUNT)?.balance).toBe(146269);
  });
});
