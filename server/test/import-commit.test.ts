import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeTestDb, type TestDb } from './helpers.ts';
import { createBatch } from '../import/pipeline.ts';
import { categorizeBatch } from '../import/categorize.ts';
import { CommitError, commitBatch } from '../import/commit.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { mockAi, seedAccount, seedCategory, seedGroup, textUpload, uploadOf } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const GROUP = '33333333-3333-4333-8333-333333333333';
const GROCERIES = '44444444-4444-4444-8444-444444444444';

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Chequing 4321', 10000);
  seedAccount(db, B, 'Savings 1111', 0);
  seedGroup(db, GROUP, 'Food');
  seedCategory(db, GROCERIES, 'Groceries', GROUP);
});
afterEach(() => t.close());

async function stage(files: Parameters<typeof createBatch>[1], account: string | null = A) {
  return createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, files, account);
}

function approveAll(batchId: string) {
  db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(batchId);
}

type Tx = Record<string, unknown> & { id: string; rev: number };

function txs(): Tx[] {
  return db.prepare('SELECT id, data, rev FROM transactions ORDER BY rev').all().map((r) => ({
    ...(JSON.parse(String(r.data)) as Record<string, unknown>),
    id: String(r.id),
    rev: Number(r.rev),
  }));
}

describe('commit', () => {
  it('refused (409) while a non-duplicate row is still pending', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')]);
    let err: unknown;
    try {
      commitBatch(db, r.id, {}, NOW);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CommitError);
    expect((err as CommitError).status).toBe(409);
    expect(txs()).toHaveLength(0);
  });

  it('writes approved rows as transactions through the sync path: device server, integer cents, rising rev', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')]);
    approveAll(r.id);
    const out = commitBatch(db, r.id, {}, NOW);
    expect(out.committed).toBe(8);
    expect(out.transactions).toHaveLength(8);
    const rows = txs();
    expect(rows.every((x) => Number.isSafeInteger(x.amount as number))).toBe(true);
    expect(rows.every((x) => x.device_id === 'server')).toBe(true);
    expect(rows[0]).toMatchObject({ date: '2026-01-05', amount: -450, description: 'Coffee Shop #1234 Toronto', account_id: A, type: 'expense' });
    const revs = rows.map((x) => x.rev);
    expect(revs).toEqual([...revs].sort((a, b) => a - b));
    expect(new Set(revs).size).toBe(revs.length);
    // The counter moved with the writes, so the browser pull (since_rev) sees them.
    const counter = Number(db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get()?.value);
    expect(counter).toBeGreaterThanOrEqual(Math.max(...revs));
  });

  it('moves the account balance like the browser add() does', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')]);
    approveAll(r.id);
    commitBatch(db, r.id, {}, NOW);
    const sum = txs().reduce((acc, x) => acc + Number(x.amount), 0);
    const acct = JSON.parse(String(db.prepare('SELECT data FROM accounts WHERE id = ?').get(A)?.data)) as { balance: number };
    expect(acct.balance).toBe(10000 + sum);
  });

  it('creates only the accounts the user confirmed, and maps the file account name to it', async () => {
    const csv = 'Account,Date,Description,Amount\nNew Visa,2026-03-01,SHOP ONE,-20.00\n';
    const r = await stage([textUpload('visa.csv', csv)], null);
    approveAll(r.id);
    const before = Number(db.prepare('SELECT COUNT(*) AS n FROM accounts').get()?.n);
    const out = commitBatch(db, r.id, { create_missing: { accounts: [{ name: 'New Visa', type: 'credit_card' }] } }, NOW);
    expect(out.created.accounts).toBe(1);
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM accounts').get()?.n)).toBe(before + 1);
    const tx = txs()[0]!;
    const newAccount = db.prepare("SELECT id, data FROM accounts WHERE data LIKE '%New Visa%'").get();
    expect(tx.account_id).toBe(String(newAccount?.id));
    expect(JSON.parse(String(newAccount?.data))).toMatchObject({ type: 'credit_card', is_budget_account: true, balance: -2000 });
  });

  it('creates a missing category and group, then assigns it to the row', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')]);
    const newCat = '88888888-8888-4888-8888-888888888888';
    db.prepare("UPDATE import_rows SET status = 'approved', proposal_json = json_set(proposal_json, '$.category_id', ?) WHERE batch_id = ? AND row_no = 1").run(newCat, r.id);
    db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND status = 'pending' AND is_duplicate = 0").run(r.id);
    const out = commitBatch(
      db,
      r.id,
      { create_missing: { categories: [{ id: newCat, name: 'Coffee', group: 'Fun', type: 'expense' }] } },
      NOW,
    );
    expect(out.created).toMatchObject({ categories: 1, groups: 1 });
    expect(txs().find((x) => x.description === 'Coffee Shop #1234 Toronto')).toMatchObject({ category_id: newCat });
  });

  it('a category id that does not exist becomes uncategorised, not an error', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')]);
    db.prepare("UPDATE import_rows SET proposal_json = json_set(proposal_json, '$.category_id', 'ghost-id'), status = 'approved' WHERE batch_id = ?").run(r.id);
    commitBatch(db, r.id, {}, NOW);
    expect(txs().every((x) => x.category_id === null)).toBe(true);
  });

  it('learns a rule when the same payee got the same category in 2+ approved rows, and updates instead of duplicating', async () => {
    const csv = 'Date,Description,Amount\n2026-01-05,SHOP ONE #11,-3.00\n2026-01-06,SHOP ONE #12,-4.00\n';
    const r = await stage([textUpload('learn.csv', csv)]);
    db.prepare("UPDATE import_rows SET status = 'approved', decided_by = 'user', proposal_json = json_set(proposal_json, '$.category_id', ?)").run(GROCERIES);
    const out = commitBatch(db, r.id, {}, NOW);
    expect(out.created.rules).toBe(1);
    const rule = db.prepare("SELECT data FROM rules WHERE deleted_at IS NULL").get();
    expect(JSON.parse(String(rule?.data))).toMatchObject({ merchant_pattern: 'shop one', category_id: GROCERIES, source: 'learned' });

    // A later batch gets the other category for the same payee: rule updated, no second rule.
    const r2 = await stage([textUpload('learn2.csv', 'Date,Description,Amount\n2026-02-05,SHOP ONE #40,-5.00\n2026-02-06,SHOP ONE #41,-6.00\n')]);
    db.prepare("UPDATE import_rows SET status = 'approved', proposal_json = json_set(proposal_json, '$.category_id', ?)").run(
      '99999999-9999-4999-8999-999999999999',
    );
    seedCategory(db, '99999999-9999-4999-8999-999999999999', 'Other');
    const out2 = commitBatch(db, r2.id, {}, NOW);
    expect(out2.created.rules).toBe(0);
    const rules = db.prepare('SELECT data FROM rules WHERE deleted_at IS NULL').all();
    expect(rules).toHaveLength(1);
    expect(JSON.parse(String(rules[0]?.data))).toMatchObject({ category_id: '99999999-9999-4999-8999-999999999999' });
  });

  it('a transfer pair: both legs approved, linked to each other, no category', async () => {
    const csv = 'Account,Date,Description,Amount\nChequing 4321,2026-01-15,CARD PAYMENT,-500.00\nSavings 1111,2026-01-16,CARD PAYMENT,500.00\n';
    const r = await stage([textUpload('moves.csv', csv)], null);
    const mock = mockAi({
      categories: [],
      decide: (p) => p.rows.map((row) => ({ i: row.i, type: 'expense', category_id: null, flags: ['credit_card_payment'], confidence: 0.9 })),
    });
    await categorizeBatch({ db, batchId: r.id, now: NOW, caps: DEFAULT_CAPS, provider: mock.provider, emit: () => {} });
    approveAll(r.id);
    const out = commitBatch(db, r.id, {}, NOW);
    expect(out.committed).toBe(2);
    const [x, y] = txs();
    expect(x).toMatchObject({ type: 'transfer', category_id: null });
    expect(x!.transfer_pair_id).toBe(y!.id);
    expect(y!.transfer_pair_id).toBe(x!.id);
  });

  it('a second commit of the same batch is refused (409)', async () => {
    const r = await stage([uploadOf('ofx-2x.ofx')]);
    approveAll(r.id);
    commitBatch(db, r.id, {}, NOW);
    expect(() => commitBatch(db, r.id, {}, NOW)).toThrow(CommitError);
  });

  it('an approved row with no account is refused and nothing is written', async () => {
    const r = await stage([uploadOf('bank-debit-credit.csv')], null);
    approveAll(r.id);
    expect(() => commitBatch(db, r.id, {}, NOW)).toThrow(/no account/);
    expect(txs()).toHaveLength(0);
  });
});
