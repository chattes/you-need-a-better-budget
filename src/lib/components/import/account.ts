// Which one account an import goes into. Plain functions, no Svelte, so tests run them directly.
// Every import needs exactly one account: the browser never sends an import without one.
import { COPY } from './copy';

/** localStorage key: the account the user picked last time, so it is the first choice next time. */
export const LAST_ACCOUNT_KEY = 'ynbb.import.lastAccount';

export interface AccountLike {
  id: string;
  is_closed?: boolean;
  deleted_at?: string | null;
}

/** Accounts an import may go into: not closed and not deleted. */
export function usableAccounts<T extends AccountLike>(accounts: readonly T[]): T[] {
  return accounts.filter((a) => !a.is_closed && !a.deleted_at);
}

/** True when the id is set and is one of the usable accounts. A deleted or closed account is not usable. */
export function isUsableChoice(id: string | null, usable: readonly AccountLike[]): boolean {
  return id !== null && usable.some((a) => a.id === id);
}

/**
 * The account to start with on step 1.
 * - The current choice, if it is still usable.
 * - Otherwise the only usable account, if there is exactly one.
 * - Otherwise the last account used, if it is still usable (several accounts).
 * - Otherwise null: the user must choose (or none exists yet).
 */
export function startAccount(
  usable: readonly AccountLike[],
  current: string | null,
  lastUsed: string | null,
): string | null {
  if (isUsableChoice(current, usable)) return current;
  const only = usable[0];
  if (usable.length === 1 && only) return only.id;
  if (isUsableChoice(lastUsed, usable)) return lastUsed;
  return null;
}

/**
 * Plain reason the step is blocked, or null when it can go on.
 * `creating` is true when the user chose "Create a new account" and typed a name.
 */
export function accountBlockReason(
  id: string | null,
  usable: readonly AccountLike[],
  creating: boolean,
): string | null {
  if (creating || isUsableChoice(id, usable)) return null;
  return usable.length === 0 ? COPY.createAccountFirst : COPY.pickAccountFirst;
}

/** Reads the last account from storage. Null when there is none or storage is not there. */
export function readLastAccount(storage: Pick<Storage, 'getItem'> | null): string | null {
  try {
    return storage?.getItem(LAST_ACCOUNT_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Saves the last account. Storage can be full or blocked; that is not a reason to stop the import. */
export function writeLastAccount(storage: Pick<Storage, 'setItem'> | null, id: string): void {
  try {
    storage?.setItem(LAST_ACCOUNT_KEY, id);
  } catch {
    // Not saved. The next import just starts with the first account instead.
  }
}
