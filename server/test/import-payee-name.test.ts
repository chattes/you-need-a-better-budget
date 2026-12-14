// Commit saves the readable payee name. The dedupe key (matching) does not change, so a re-import is all duplicates.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeTestDb, type TestDb } from './helpers.ts';
import { createBatch } from '../import/pipeline.ts';
import { commitBatch } from '../import/commit.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { seedAccount, uploadOf } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Chequing 4321', 10000);
});
afterEach(() => t.close());

const stage = (name: string) =>
  createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, [uploadOf(name)], A);

describe('payee name on import', () => {
  it('commit saves "Grocery Mart Synth" for the row "GROCERY MART SYNTH"', async () => {
    const r = await stage('bank-chequing.csv');
    db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(r.id);
    commitBatch(db, r.id, {}, NOW);
    const descriptions = db
      .prepare('SELECT json_extract(data, \'$.description\') AS d FROM transactions')
      .all()
      .map((x) => String(x.d));
    expect(descriptions).toContain('Grocery Mart Synth');
    expect(descriptions).not.toContain('GROCERY MART SYNTH');
  });

  it('keeps the original text in description_raw of the import row', async () => {
    const r = await stage('bank-chequing.csv');
    const raw = db
      .prepare("SELECT description_raw AS d FROM import_rows WHERE batch_id = ? AND description_raw LIKE '%GROCERY%'")
      .get(r.id);
    expect(String(raw?.d)).toBe('GROCERY MART SYNTH');
  });

  it('re-import of the same file is still all duplicates (dedupe key unchanged)', async () => {
    const first = await stage('bank-chequing.csv');
    db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(first.id);
    commitBatch(db, first.id, {}, NOW);
    const second = await stage('bank-chequing.csv');
    const rows = db.prepare('SELECT is_duplicate FROM import_rows WHERE batch_id = ?').all(second.id);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => Number(x.is_duplicate) === 1)).toBe(true);
  });
});
