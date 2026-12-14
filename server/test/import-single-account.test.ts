// Import: when a batch has a default account (the browser always sends one), EVERY row of EVERY file
// goes to it. The file-name / OFX ACCTID guess is only information (account_guess, accounts_found).
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeTestDb, type TestDb } from './helpers.ts';
import { createBatch, type UploadResult } from '../import/pipeline.ts';
import { commitBatch } from '../import/commit.ts';
import { categorizeBatch } from '../import/categorize.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { LEFT_OUT_REASON } from '../import/transfers.ts';
import { seed, seedAccount, textUpload, uploadOf } from './import-helpers.ts';

const NOW = new Date('2026-03-10T12:00:00.000Z');
const HOUSEHOLD = '11111111-1111-4111-8111-111111111111';
const CHEQUING = '22222222-2222-4222-8222-222222222222'; // name ends in 2222 (OFX ACCTID 11112222)
const VISA = '33333333-3333-4333-8333-333333333333'; // name ends in 4444 (OFX ACCTID 33334444)

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, HOUSEHOLD, 'Household', 0);
  seedAccount(db, CHEQUING, 'Chequing 2222', 0);
  seedAccount(db, VISA, 'Visa 4444', 0);
});
afterEach(() => t.close());

interface StagedRow {
  source_file: string;
  description_raw: string;
  status: string;
  is_duplicate: number;
  account_id: string | null;
  proposal: Record<string, unknown>;
}

function rowsOf(batchId: string): StagedRow[] {
  return db
    .prepare('SELECT source_file, description_raw, status, is_duplicate, account_id, proposal_json FROM import_rows WHERE batch_id = ? ORDER BY row_no')
    .all(batchId)
    .map((r) => ({
      source_file: String(r.source_file),
      description_raw: String(r.description_raw),
      status: String(r.status),
      is_duplicate: Number(r.is_duplicate),
      account_id: r.account_id === null ? null : String(r.account_id),
      proposal: JSON.parse(String(r.proposal_json)) as Record<string, unknown>,
    }));
}

function byText(rows: StagedRow[], text: string): StagedRow {
  const found = rows.find((r) => r.description_raw === text);
  if (!found) throw new Error(`no row ${text}`);
  return found;
}

function seedTx(id: string, date: string, amount: number, description: string, accountId: string): void {
  seed(db, 'transactions', id, { date, amount, description, account_id: accountId, type: 'expense', category_id: null, notes: '' });
}

async function stage(files: Parameters<typeof createBatch>[1], account: string | null): Promise<UploadResult> {
  return createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, files, account);
}

// A CSV whose FILE NAME points at the Chequing account, and a Visa CSV with its own name.
// The Account column is the bank's own name for the account. It is the guess the batch must NOT follow.
const CHEQUING_CSV = textUpload('bank.csv', 'Date,Description,Amount,Account\n2026-03-01,COFFEE SHOP SYNTH,-4.50,Chequing 2222\n2026-03-02,GROCERY MART SYNTH,-87.31,Chequing 2222\n');
const PLAIN_VISA_CSV = 'Date,Description,Amount\n2026-03-03,CARD PAYMENT THANK YOU,-450.00\n';

describe('default account for the whole batch', () => {
  it('every row of every file goes to the default account, even when a file name or OFX ACCTID matches another account', async () => {
    const r = await stage([CHEQUING_CSV, uploadOf('ofx-two-accounts.ofx')], HOUSEHOLD);
    const rows = rowsOf(r.id);
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.every((x) => x.account_id === HOUSEHOLD)).toBe(true);
    // Guess is still computed and shown for the CSV, but it does not move the row.
    expect(r.files[0]!.account_guess).toMatchObject({ accountId: CHEQUING, matchedBy: 'name' });
  });

  it('account_guess and accounts_found stay informational: each OFX ACCTID still lists the account it matched', async () => {
    const r = await stage([uploadOf('ofx-two-accounts.ofx')], HOUSEHOLD);
    const ofx = r.files[0]!;
    expect(ofx.accounts_found).toEqual([
      { last4: '2222', account_id: CHEQUING },
      { last4: '4444', account_id: VISA },
    ]);
    expect(rowsOf(r.id).every((x) => x.account_id === HOUSEHOLD)).toBe(true);
  });

  it('without a default account (API callers) the file guess still decides the row account, as before', async () => {
    const r = await stage([CHEQUING_CSV], null);
    const rows = rowsOf(r.id);
    expect(rows.every((x) => x.account_id === CHEQUING)).toBe(true);
  });

  it('re-import of the same files: every row comes back as a duplicate', async () => {
    const first = await stage([CHEQUING_CSV, uploadOf('ofx-two-accounts.ofx')], HOUSEHOLD);
    db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND status = 'pending'").run(first.id);
    commitBatch(db, first.id, {}, NOW);
    const second = await stage([CHEQUING_CSV, uploadOf('ofx-two-accounts.ofx')], HOUSEHOLD);
    const rows = rowsOf(second.id);
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.every((x) => x.is_duplicate === 1)).toBe(true);
    expect(second.files.every((f) => f.duplicates === f.rows)).toBe(true);
  });

  it('a row with the same date, amount and payee in ANOTHER account is not a duplicate of a household row', async () => {
    seedTx('44444444-4444-4444-8444-444444444444', '2026-03-03', -45000, 'CARD PAYMENT THANK YOU', VISA);
    const r = await stage([textUpload('bank.csv', PLAIN_VISA_CSV)], HOUSEHOLD);
    expect(byText(rowsOf(r.id), 'CARD PAYMENT THANK YOU')).toMatchObject({ account_id: HOUSEHOLD, is_duplicate: 0 });
  });

  it('legacy: a transaction stored in the file-guessed account (old per-file rule) still counts as a duplicate', async () => {
    seedTx('55555555-5555-4555-8555-555555555555', '2026-03-01', -450, 'COFFEE SHOP SYNTH', CHEQUING);
    const r = await stage([CHEQUING_CSV], HOUSEHOLD);
    expect(byText(rowsOf(r.id), 'COFFEE SHOP SYNTH')).toMatchObject({ account_id: HOUSEHOLD, is_duplicate: 1 });
    expect(byText(rowsOf(r.id), 'GROCERY MART SYNTH')).toMatchObject({ is_duplicate: 0 });
  });

  it('a same-account move across two files still pairs when both files go to the default account', async () => {
    const bank = textUpload('bank.csv', 'Date,Description,Amount,Account\n2026-03-04,CARD PAYMENT THANK YOU,450.00,Chequing 2222\n');
    const card = textUpload('card.csv', 'Date,Description,Amount,Account\n2026-03-03,CARD PAYMENT THANK YOU,-450.00,Visa 4444\n');
    const r = await stage([bank, card], HOUSEHOLD);
    await categorizeBatch({ db, batchId: r.id, now: NOW, caps: DEFAULT_CAPS, provider: null, emit: () => {} });
    const rows = rowsOf(r.id);
    const debit = rows.find((x) => x.source_file === 'card.csv' &&  x.description_raw === 'CARD PAYMENT THANK YOU');
    const credit = rows.find((x) => x.source_file === 'bank.csv' && x.description_raw === 'CARD PAYMENT THANK YOU');
    expect(debit).toBeTruthy();
    expect(credit).toBeTruthy();
    expect(debit!.account_id).toBe(HOUSEHOLD);
    expect(credit!.account_id).toBe(HOUSEHOLD);
    expect(debit!.status).toBe('skipped');
    expect(credit!.status).toBe('skipped');
    expect(debit!.proposal).toMatchObject({ internal_pair: true, skip_reason: LEFT_OUT_REASON });
    expect(credit!.proposal).toMatchObject({ internal_pair: true, skip_reason: LEFT_OUT_REASON });
  });
});
