// @vitest-environment node
// Which one account an import goes into: one account, many, none, a deleted account, and the saved choice.
import { describe, expect, it } from 'vitest';
import { COPY } from '$lib/components/import/copy';
import {
  LAST_ACCOUNT_KEY,
  accountBlockReason,
  isUsableChoice,
  readLastAccount,
  startAccount,
  usableAccounts,
  writeLastAccount,
} from '$lib/components/import/account';

const A = { id: 'acc-a', name: 'Chequing', is_closed: false, deleted_at: null };
const B = { id: 'acc-b', name: 'Visa', is_closed: false, deleted_at: null };
const GONE = { id: 'acc-gone', name: 'Old', is_closed: false, deleted_at: '2026-06-01T00:00:00Z' };
const CLOSED = { id: 'acc-closed', name: 'Shut', is_closed: true, deleted_at: null };

describe('usableAccounts', () => {
  it('drops closed and deleted accounts', () => {
    expect(usableAccounts([A, GONE, CLOSED, B]).map((a) => a.id)).toEqual(['acc-a', 'acc-b']);
  });
});

describe('startAccount: one account', () => {
  it('preselects the only account', () => {
    expect(startAccount([A], null, null)).toBe('acc-a');
  });

  it('keeps the only account even when the saved choice is something else', () => {
    expect(startAccount([A], 'acc-gone', 'acc-b')).toBe('acc-a');
  });
});

describe('startAccount: many accounts', () => {
  it('preselects the most recently used account', () => {
    expect(startAccount([A, B], null, 'acc-b')).toBe('acc-b');
  });

  it('keeps the current choice when it is still usable', () => {
    expect(startAccount([A, B], 'acc-a', 'acc-b')).toBe('acc-a');
  });

  it('has no choice when nothing was used before (the user must pick)', () => {
    expect(startAccount([A, B], null, null)).toBeNull();
  });

  it('ignores a last-used account that was deleted', () => {
    expect(startAccount([A, B], null, 'acc-gone')).toBeNull();
  });
});

describe('startAccount: none, or a deleted account', () => {
  it('is null when no account exists', () => {
    expect(startAccount([], null, null)).toBeNull();
  });

  it('is null when the chosen account was deleted and several are left', () => {
    expect(startAccount([A, B], 'acc-gone', null)).toBeNull();
  });

  it('moves to the only usable account when the chosen one was deleted', () => {
    expect(startAccount([A], 'acc-gone', null)).toBe('acc-a');
  });
});

describe('isUsableChoice', () => {
  it('is false for null, for a deleted account and for a closed account', () => {
    const usable = usableAccounts([A, GONE, CLOSED]);
    expect(isUsableChoice(null, usable)).toBe(false);
    expect(isUsableChoice('acc-gone', usable)).toBe(false);
    expect(isUsableChoice('acc-closed', usable)).toBe(false);
    expect(isUsableChoice('acc-a', usable)).toBe(true);
  });
});

describe('accountBlockReason', () => {
  it('says to pick an account when some exist', () => {
    expect(accountBlockReason(null, [A, B], false)).toBe(COPY.pickAccountFirst);
  });

  it('says to create the household account when none exist', () => {
    expect(accountBlockReason(null, [], false)).toBe(COPY.createAccountFirst);
  });

  it('is null once a usable account is chosen', () => {
    expect(accountBlockReason('acc-b', [A, B], false)).toBeNull();
  });

  it('is null while a new account is being typed in', () => {
    expect(accountBlockReason(null, [], true)).toBeNull();
  });

  it('never reads as "the file decides"', () => {
    expect(accountBlockReason(null, [A], false)).not.toMatch(/file/i);
  });
});

describe('last used account storage', () => {
  function fakeStorage(fail = false) {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (k: string) => {
        if (fail) throw new Error('blocked');
        return data.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (fail) throw new Error('full');
        data.set(k, v);
      },
    };
  }

  it('remembers the last choice under its own key', () => {
    const store = fakeStorage();
    writeLastAccount(store, 'acc-b');
    expect(store.data.get(LAST_ACCOUNT_KEY)).toBe('acc-b');
    expect(readLastAccount(store)).toBe('acc-b');
  });

  it('gives null when nothing is saved or storage is not there', () => {
    expect(readLastAccount(fakeStorage())).toBeNull();
    expect(readLastAccount(null)).toBeNull();
  });

  it('does not throw when storage is blocked', () => {
    expect(readLastAccount(fakeStorage(true))).toBeNull();
    expect(() => writeLastAccount(fakeStorage(true), 'acc-b')).not.toThrow();
  });
});
