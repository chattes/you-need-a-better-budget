// Account guess and period checks (plan 8.2 stage 3). Matches names and last 4 digits of existing accounts.
import type { DatabaseSync } from 'node:sqlite';
import type { AccountHint, Period } from './types.ts';

export interface AccountRef {
  id: string;
  name: string;
}

export interface AccountGuess {
  accountId: string | null;
  /** Name from the file, for a new account the user may create at commit. */
  name: string | null;
  last4: string | null;
  matchedBy: 'name' | 'last4' | 'default' | null;
}

/** Live accounts (not soft-deleted) from the entity table. */
export function loadAccounts(db: DatabaseSync): AccountRef[] {
  const rows = db.prepare('SELECT id, data FROM accounts WHERE deleted_at IS NULL').all();
  return rows.map((r) => {
    const data = JSON.parse(String(r.data)) as { name?: unknown };
    return { id: String(r.id), name: typeof data.name === 'string' ? data.name : '' };
  });
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Account for one row. Name first, then the last 4 digits (matched against account names, which
 * is the only place the app keeps digits), then the default account from the upload form.
 */
export function guessAccount(
  hint: AccountHint | null,
  accounts: readonly AccountRef[],
  defaultAccountId: string | null,
): AccountGuess {
  const name = hint?.name?.trim() || null;
  const last4 = hint?.last4 ?? (hint?.acctId ? hint.acctId.replace(/\D/g, '').slice(-4) || null : null);

  if (name) {
    const byName = accounts.find((a) => sameName(a.name, name));
    if (byName) return { accountId: byName.id, name, last4, matchedBy: 'name' };
  }
  if (last4) {
    const pattern = new RegExp(`(^|\\D)${last4}(\\D|$)`);
    const byDigits = accounts.filter((a) => pattern.test(a.name));
    if (byDigits.length === 1) return { accountId: byDigits[0]!.id, name, last4, matchedBy: 'last4' };
  }
  if (defaultAccountId && accounts.some((a) => a.id === defaultAccountId)) {
    return { accountId: defaultAccountId, name, last4, matchedBy: 'default' };
  }
  return { accountId: null, name, last4, matchedBy: null };
}

/** Key used for dedupe while the account is not known: the name from the file. */
export function accountKeyOf(accountId: string | null, guess: AccountGuess): string {
  return accountId ?? `guess:${(guess.name ?? guess.last4 ?? '').toLowerCase()}`;
}

export function periodsOverlap(a: Period, b: Period): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/** Other batches (not cancelled) whose files used the same account and an overlapping period. */
export function overlappingBatches(
  db: DatabaseSync,
  batchId: string,
  accountId: string,
  period: Period,
): number {
  const rows = db
    .prepare("SELECT id, files_json FROM import_batches WHERE id <> ? AND status <> 'cancelled'")
    .all(batchId);
  let count = 0;
  for (const row of rows) {
    const files = JSON.parse(String(row.files_json)) as Array<{ account_id?: string | null; period?: Period | null }>;
    if (files.some((f) => f.account_id === accountId && f.period && periodsOverlap(f.period, period))) count++;
  }
  return count;
}
