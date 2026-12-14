// Duplicate keys (plan 8.3). Keys are the first 32 hex of SHA-256 over a fixed text.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { importId } from '../../shared/csv.ts';
import { normalisePayee } from '../../shared/payee.ts';

export function shortHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

/** sha256(date|amount|payee|account). Account is the id, or a guess key while the account is unknown. */
export function baseKey(date: string, amountCents: number, payeeClean: string, accountKey: string): string {
  return shortHash(`${date}|${amountCents}|${payeeClean}|${accountKey}`);
}

/**
 * OFX FITID key. The FITID is only unique in the bank's view, and banks reuse values (for example "0"),
 * so a FITID alone is never enough. The key includes date, amount and account: a row matches only when
 * all four are the same (VERIFY_c1 item 1).
 */
export function fitidKey(accountKey: string, fitid: string, date: string, amountCents: number): string {
  return shortHash(`fitid|${accountKey}|${fitid}|${date}|${amountCents}`);
}

/**
 * Occurrence rule: the first identical row in a file keeps the base key. The second identical row
 * in the same file gets its own key, so two real purchases the same day are both kept.
 * Re-importing the same file gives the same occurrence numbers, so all of them match.
 */
export function occurrenceKey(base: string, occurrence: number): string {
  return occurrence <= 1 ? base : shortHash(`${base}|${occurrence}`);
}

/** Legacy 8-hex id from the browser CSV import (shared/csv.ts importId). */
export function legacyKey(date: string, amountCents: number, description: string, accountName: string): string {
  return importId(date, amountCents, description, accountName);
}

export interface ExistingIndex {
  /** Import ids and recomputed base keys of live transactions. */
  keys: Set<string>;
  /** Legacy 8-hex import ids with the date and amount they belong to. */
  legacy: Map<string, { date: string; amount: number }>;
}

/** Index of live transactions. Recomputes the base key of each one, so rows added by hand also match. */
export function loadExisting(db: DatabaseSync): ExistingIndex {
  const index: ExistingIndex = { keys: new Set(), legacy: new Map() };
  const rows = db.prepare('SELECT data FROM transactions WHERE deleted_at IS NULL').all();
  for (const row of rows) {
    const t = JSON.parse(String(row.data)) as {
      date?: string;
      amount?: number;
      description?: string;
      account_id?: string;
      import_id?: string;
    };
    if (t.import_id) {
      if (t.import_id.length === 8) index.legacy.set(t.import_id, { date: t.date ?? '', amount: t.amount ?? 0 });
      else index.keys.add(t.import_id);
    }
    if (t.date && typeof t.amount === 'number' && t.account_id) {
      index.keys.add(baseKey(t.date, t.amount, normalisePayee(t.description ?? ''), t.account_id));
    }
  }
  return index;
}

export interface KeyedRow {
  /** Keys that make this row a duplicate when any of them is already known. */
  keys: string[];
  /** The legacy id check: date, amount, and legacy key. */
  legacyId: string;
  date: string;
  amountCents: number;
}

/**
 * Marks duplicates in file order. A row is a duplicate when a key is in the database or was seen
 * earlier in this batch (any file). Returns one boolean per row.
 */
export function markDuplicates(rows: readonly KeyedRow[], existing: ExistingIndex): boolean[] {
  const seen = new Set<string>();
  return rows.map((row) => {
    const known = row.keys.some((k) => existing.keys.has(k) || seen.has(k));
    const legacy = existing.legacy.get(row.legacyId);
    const legacyHit = legacy !== undefined && legacy.date === row.date && legacy.amount === row.amountCents;
    const dup = known || legacyHit;
    for (const k of row.keys) seen.add(k);
    return dup;
  });
}
