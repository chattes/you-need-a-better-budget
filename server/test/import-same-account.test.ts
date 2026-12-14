// Moves between the user's own accounts when every statement lands in ONE account (household account).
// A bank debit and the matching card credit are both in that account, so they are left out (skipped)
// instead of being counted twice. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, postJson, type TestApp, type TestDb } from './helpers.ts';
import { createBatch } from '../import/pipeline.ts';
import { categorizeBatch } from '../import/categorize.ts';
import { commitBatch } from '../import/commit.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { LEFT_OUT_REASON, hasTransferKeyword, pairSameAccount, type SameAccountCandidate } from '../import/transfers.ts';
import { fixtureBytes, parseSse, seedAccount, textUpload, uploadOf } from './import-helpers.ts';

const NOW = new Date('2026-03-10T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';

const BANK = 'bank-chequing.csv';
const CARD = 'card-statement.csv';

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Household', 0);
});
afterEach(() => t.close());

// Test bodies are read loosely on purpose: each assertion checks the shape it needs.
interface StagedRow {
  id: string;
  row_no: number;
  source_file: string;
  date: string;
  amount_cents: number;
  description_raw: string;
  status: string;
  is_duplicate: number;
  dedupe_key: string;
  proposal: Record<string, unknown>;
}

function rowsOf(batchId: string): StagedRow[] {
  return db
    .prepare('SELECT * FROM import_rows WHERE batch_id = ? ORDER BY row_no')
    .all(batchId)
    .map((r) => ({
      id: String(r.id),
      row_no: Number(r.row_no),
      source_file: String(r.source_file),
      date: String(r.date),
      amount_cents: Number(r.amount_cents),
      description_raw: String(r.description_raw),
      status: String(r.status),
      is_duplicate: Number(r.is_duplicate),
      dedupe_key: String(r.dedupe_key),
      proposal: JSON.parse(String(r.proposal_json)) as Record<string, unknown>,
    }));
}

function byText(rows: StagedRow[], text: string): StagedRow {
  const found = rows.find((r) => r.description_raw === text);
  if (!found) throw new Error(`no row ${text}`);
  return found;
}

function txs(): Array<{ description: string; amount: number; account_id: string }> {
  return db
    .prepare('SELECT data FROM transactions WHERE deleted_at IS NULL ORDER BY rev')
    .all()
    .map((r) => JSON.parse(String(r.data)) as { description: string; amount: number; account_id: string });
}

async function stage(files: Parameters<typeof createBatch>[1], account: string | null = A) {
  return createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, files, account);
}

async function sort(batchId: string): Promise<void> {
  await categorizeBatch({ db, batchId, now: NOW, caps: DEFAULT_CAPS, provider: null, emit: () => {} });
}

function approveAllPending(batchId: string): void {
  db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(batchId);
}

function cand(over: Partial<SameAccountCandidate> & { index: number }): SameAccountCandidate {
  return { date: '2026-03-01', amountCents: -45000, accountId: A, sourceFile: 'bank.csv', signal: true, ...over };
}

describe('pairSameAccount (pure rule)', () => {
  it('pairs a debit and a credit of one account from two different files, with a signal', () => {
    const pairs = pairSameAccount([cand({ index: 0 }), cand({ index: 1, date: '2026-03-02', amountCents: 45000, sourceFile: 'card.csv', signal: false })]);
    expect(pairs).toEqual([[0, 1]]);
  });

  it('never pairs two rows of the same file', () => {
    const pairs = pairSameAccount([cand({ index: 0 }), cand({ index: 1, date: '2026-03-02', amountCents: 45000 })]);
    expect(pairs).toEqual([]);
  });

  it('a gap of 4 days does not pair; 3 days does', () => {
    const far = [cand({ index: 0 }), cand({ index: 1, date: '2026-03-05', amountCents: 45000, sourceFile: 'card.csv' })];
    const near = [cand({ index: 0 }), cand({ index: 1, date: '2026-03-04', amountCents: 45000, sourceFile: 'card.csv' })];
    expect(pairSameAccount(far)).toEqual([]);
    expect(pairSameAccount(near)).toEqual([[0, 1]]);
  });

  it('needs a signal on at least one row', () => {
    const pairs = pairSameAccount([
      cand({ index: 0, signal: false }),
      cand({ index: 1, date: '2026-03-02', amountCents: 45000, sourceFile: 'card.csv', signal: false }),
    ]);
    expect(pairs).toEqual([]);
  });

  it('does not pair across accounts (that rule lives in transfers.ts pairTransfers)', () => {
    const pairs = pairSameAccount([cand({ index: 0 }), cand({ index: 1, date: '2026-03-02', amountCents: 45000, accountId: 'other', sourceFile: 'card.csv' })]);
    expect(pairs).toEqual([]);
  });

  it('a row pairs at most once: the closest date wins', () => {
    const pairs = pairSameAccount([
      cand({ index: 0, date: '2026-03-02' }),
      cand({ index: 1, date: '2026-03-01', amountCents: 45000, sourceFile: 'card.csv' }),
      cand({ index: 2, date: '2026-03-05', amountCents: 45000, sourceFile: 'card.csv' }),
    ]);
    expect(pairs).toEqual([[0, 1]]);
  });

  it('on a tie in distance the lower index wins, deterministically', () => {
    const rows = [
      cand({ index: 0, date: '2026-03-02' }),
      cand({ index: 1, date: '2026-03-01', amountCents: 45000, sourceFile: 'card.csv' }),
      cand({ index: 2, date: '2026-03-03', amountCents: 45000, sourceFile: 'card.csv' }),
    ];
    expect(pairSameAccount(rows)).toEqual([[0, 1]]);
    expect(pairSameAccount([...rows].reverse())).toEqual([[0, 1]]);
  });

  it('hasTransferKeyword matches whole words only, ignoring case', () => {
    expect(hasTransferKeyword('card payment thank you')).toBe(true);
    expect(hasTransferKeyword('VISA CARD')).toBe(true);
    expect(hasTransferKeyword('e-transfer to sam')).toBe(true);
    expect(hasTransferKeyword('coffee shop')).toBe(false);
    expect(hasTransferKeyword('paymentsystem co')).toBe(false);
  });
});

describe('same-account moves in a batch', () => {
  it('bank debit and card credit in two files: both legs skipped, linked, with the plain reason', async () => {
    const r = await stage([uploadOf(BANK), uploadOf(CARD)]);
    await sort(r.id);
    const rows = rowsOf(r.id);
    const debit = byText(rows, 'CARD PAYMENT THANK YOU');
    const credit = byText(rows, 'PAYMENT RECEIVED THANK YOU');
    expect(debit).toMatchObject({ status: 'skipped', is_duplicate: 0 });
    expect(credit).toMatchObject({ status: 'skipped', is_duplicate: 0 });
    expect(debit.proposal).toMatchObject({ internal_pair: true, pair_id: credit.id, skip_reason: LEFT_OUT_REASON });
    expect(credit.proposal).toMatchObject({ internal_pair: true, pair_id: debit.id, skip_reason: LEFT_OUT_REASON });
    expect(LEFT_OUT_REASON).toBe('A transfer between your own accounts. Skipped so it is not counted twice.');
    // The other rows of both files stay pending for the user.
    expect(rows.filter((x) => x.status === 'pending')).toHaveLength(5);
  });

  it('the same two amounts inside ONE file are not paired', async () => {
    const csv = ['Date,Description,Amount', '2026-03-01,CARD PAYMENT,-450.00', '2026-03-02,PAYMENT RECEIVED,450.00'].join('\n');
    const r = await stage([textUpload('one.csv', csv)]);
    await sort(r.id);
    const rows = rowsOf(r.id);
    expect(rows.map((x) => x.status)).toEqual(['pending', 'pending']);
    expect(rows.some((x) => x.proposal.internal_pair === true)).toBe(false);
  });

  it('a 4-day gap between the two legs is not paired', async () => {
    const bank = textUpload('bank.csv', 'Date,Description,Amount\n2026-03-01,CARD PAYMENT,-450.00\n');
    const card = textUpload('card.csv', 'Date,Description,Amount\n2026-03-05,PAYMENT RECEIVED,450.00\n');
    const r = await stage([bank, card]);
    await sort(r.id);
    expect(rowsOf(r.id).map((x) => x.status)).toEqual(['pending', 'pending']);
  });

  it('one credit with two matching debits: only the closest debit is paired', async () => {
    const bank = textUpload('bank.csv', 'Date,Description,Amount\n2026-03-02,CARD PAYMENT,-450.00\n');
    const card = textUpload('card.csv', 'Date,Description,Amount\n2026-03-01,PAYMENT RECEIVED,450.00\n2026-03-05,PAYMENT RECEIVED,450.00\n');
    const r = await stage([bank, card]);
    await sort(r.id);
    const rows = rowsOf(r.id);
    expect(rows.map((x) => x.status)).toEqual(['skipped', 'skipped', 'pending']);
    expect(rows[0]!.proposal.pair_id).toBe(rows[1]!.id);
    expect(rows[2]!.proposal.internal_pair).toBeUndefined();
  });

  it('two same-amount rows with no signal (no keyword, no flag) are not paired', async () => {
    const bank = textUpload('bank.csv', 'Date,Description,Amount\n2026-03-01,COFFEE SHOP,-450.00\n');
    const card = textUpload('card.csv', 'Date,Description,Amount\n2026-03-02,HARDWARE STORE,450.00\n');
    const r = await stage([bank, card]);
    await sort(r.id);
    expect(rowsOf(r.id).map((x) => x.status)).toEqual(['pending', 'pending']);
  });

  it('re-import of the same two files: no new pending rows, the legs come back skipped, nothing counted as a duplicate', async () => {
    const first = await stage([uploadOf(BANK), uploadOf(CARD)]);
    await sort(first.id);
    const second = await stage([uploadOf(BANK), uploadOf(CARD)]);
    expect(second.files.every((f) => f.duplicates === 0)).toBe(true);
    await sort(second.id);
    const rows = rowsOf(second.id);
    // The five other rows are new and pending, as on any first import. The two legs are not.
    expect(rows.filter((x) => x.status === 'pending').map((x) => x.description_raw)).not.toContain('CARD PAYMENT THANK YOU');
    expect(rows.filter((x) => x.status === 'pending').map((x) => x.description_raw)).not.toContain('PAYMENT RECEIVED THANK YOU');
    expect(rows.filter((x) => x.status === 'pending')).toHaveLength(5);
    expect(byText(rows, 'CARD PAYMENT THANK YOU')).toMatchObject({ status: 'skipped', is_duplicate: 0 });
    expect(byText(rows, 'PAYMENT RECEIVED THANK YOU')).toMatchObject({ status: 'skipped', is_duplicate: 0 });
  });

  it('left-out rows keep their dedupe key, so the key is stored for later imports', async () => {
    const r = await stage([uploadOf(BANK), uploadOf(CARD)]);
    await sort(r.id);
    const rows = rowsOf(r.id);
    for (const x of [byText(rows, 'CARD PAYMENT THANK YOU'), byText(rows, 'PAYMENT RECEIVED THANK YOU')]) {
      expect(x.dedupe_key).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it('un-skip (PATCH status pending) then approve and commit writes the row; the other leg stays out', async () => {
    const app: TestApp = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS });
    const r = await stage([uploadOf(BANK), uploadOf(CARD)]);
    await sort(r.id);
    const debit = byText(rowsOf(r.id), 'CARD PAYMENT THANK YOU');

    const patch = await app.request(`/api/import/rows/${debit.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'pending' }),
    });
    expect(patch.status).toBe(200);
    const after = (await patch.json()) as { status: string; proposal: Record<string, unknown> };
    expect(after.status).toBe('pending');
    expect(after.proposal.internal_pair).toBeUndefined();
    expect(after.proposal.kept_by_user).toBe(true);

    // A second sort does not pair the kept row again.
    await sort(r.id);
    expect(byText(rowsOf(r.id), 'CARD PAYMENT THANK YOU').status).toBe('pending');

    approveAllPending(r.id);
    commitBatch(db, r.id, {}, NOW);
    const written = txs().map((x) => x.description);
    // Committed transactions carry the readable payee name (title case). The import row keeps the original.
    expect(written).toContain('Card Payment Thank You');
    expect(written).not.toContain('PAYMENT RECEIVED THANK YOU');
  });

  it('commit of the other rows works; left-out legs are not written and not in the balance', async () => {
    const r = await stage([uploadOf(BANK), uploadOf(CARD)]);
    await sort(r.id);
    approveAllPending(r.id);
    const result = commitBatch(db, r.id, {}, NOW);
    expect(result.committed).toBe(5);
    const written = txs();
    expect(written.map((x) => x.description).sort()).toEqual(
      ['Bookshop Synth', 'Coffee Shop Synth', 'Grocery Mart Synth', 'Hardware Synth Store', 'Payroll Synth Co'].sort(),
    );
    const account = JSON.parse(String(db.prepare('SELECT data FROM accounts WHERE id = ?').get(A)?.data)) as { balance: number };
    const balance = account.balance;
    // Sum of the written rows only: 2000.00 - 87.31 - 4.50 - 42.10 - 18.00.
    expect(balance).toBe(200000 - 8731 - 450 - 4210 - 1800);
    expect(written.reduce((n, x) => n + x.amount, 0)).toBe(balance);
  });
});

describe('end to end: upload, sort, review, commit, pull', () => {
  it('two fixture CSVs into one account: only the non-moved rows reach the pull', async () => {
    // A fresh database with the account created through sync, as the browser does it.
    const fresh = makeTestDb();
    try {
      const app = makeApp(fresh.db, fresh.dir, false, { importCaps: DEFAULT_CAPS });
      const acct = '55555555-5555-4555-8555-555555555555';
      const pushed = await postJson(app, '/api/sync/push', {
        device_id: 'test-device',
        changes: [
          {
            entity: 'accounts',
            id: acct,
            operation: 'upsert',
            data: { name: 'Household', type: 'chequing', balance: 0, currency: 'CAD', is_budget_account: true, is_closed: false, sort_order: 0, created_at: '2026-03-01T00:00:00.000Z', device_id: 'test-device' },
            updated_at: '2026-03-01T00:00:00.000Z',
          },
        ],
      });
      expect(pushed.status).toBe(200);

      const form = new FormData();
      form.append('files', new File([fixtureBytes(BANK) as BlobPart], BANK, { type: 'text/csv' }));
      form.append('files', new File([fixtureBytes(CARD) as BlobPart], CARD, { type: 'text/csv' }));
      form.append('default_account_id', acct);
      const up = await app.request('/api/import/batches', { method: 'POST', body: form });
      expect(up.status).toBe(201);
      const batch = (await up.json()) as { id: string; files: Array<{ rows: number }> };
      expect(batch.files.map((f) => f.rows)).toEqual([4, 3]);

      const sorted = await app.request(`/api/import/batches/${batch.id}/categorize`, { method: 'POST' });
      expect(sorted.status).toBe(200);
      const events = parseSse(await sorted.text());
      expect(events.some((e) => e.event === 'batch_done')).toBe(true);

      const page = (await (await app.request(`/api/import/batches/${batch.id}/rows?limit=500`)).json()) as {
        rows: Array<{ status: string; description_raw: string }>;
      };
      expect(page.rows.filter((x) => x.status === 'skipped').map((x) => x.description_raw).sort()).toEqual([
        'CARD PAYMENT THANK YOU',
        'PAYMENT RECEIVED THANK YOU',
      ]);
      expect(page.rows.filter((x) => x.status === 'pending')).toHaveLength(5);

      const approved = await app.request(`/api/import/batches/${batch.id}/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ all_pending: true }),
      });
      expect(await approved.json()).toEqual({ approved: 5 });

      const committed = await app.request(`/api/import/batches/${batch.id}/commit`, { method: 'POST' });
      expect(committed.status).toBe(200);
      expect(((await committed.json()) as { committed: number }).committed).toBe(5);

      const pull = (await (await app.request('/api/sync/pull?since_rev=0')).json()) as {
        changes: Array<{ entity: string; data: { description?: string } }>;
      };
      const moved = pull.changes
        .filter((c) => c.entity === 'transactions')
        .map((c) => c.data.description)
        .sort();
      expect(moved).toEqual(['Bookshop Synth', 'Coffee Shop Synth', 'Grocery Mart Synth', 'Hardware Synth Store', 'Payroll Synth Co'].sort());
    } finally {
      fresh.close();
    }
  });
});
