// Pure checks for the import bugs found in the browser test (e0b): summary cards, newest date, plain messages, wording.
import { describe, expect, it } from 'vitest';
import type { ImportRow } from '$lib/api/import-client';
import { newestApprovedDate, summaryCounts } from '$lib/components/import/review';
import { COPY } from '$lib/components/import/copy';
import { friendlyWarning, plainServerMessage } from '$lib/components/import/warnings';

function row(id: string, over: Partial<ImportRow> = {}): ImportRow {
  return {
    id,
    source_file: 'jan.csv',
    row_no: 1,
    date: '2026-03-03',
    amount_cents: -1000,
    description_raw: 'SHOP',
    payee_clean: 'shop',
    payee_name: 'Shop',
    is_duplicate: false,
    decided_by: 'rule',
    proposal: { type: 'expense', category_id: 'c1', tags: [], flags: [], confidence: 0.9 },
    status: 'pending',
    account_id: 'acc-1',
    ...over,
  };
}

const LEFT_OUT: Partial<ImportRow> = {
  status: 'skipped',
  proposal: { type: 'transfer', category_id: null, tags: [], flags: ['transfer'], confidence: 1, internal_pair: true },
};

describe('summaryCounts (bug 9): cards that add up', () => {
  it('approving a sorted row keeps it in New', () => {
    const before = summaryCounts([row('a'), row('b')]);
    const after = summaryCounts([row('a', { status: 'approved' }), row('b')]);
    expect(before.newRows).toBe(2);
    expect(after.newRows).toBe(2);
    expect(after.needLook).toBe(0);
  });

  it('approved rows count as New, never as zero', () => {
    const c = summaryCounts([row('a', { status: 'approved' }), row('b', { status: 'approved' })]);
    expect(c).toMatchObject({ newRows: 2, alreadyIn: 0, needLook: 0, leftOut: 0, skipped: 0 });
  });

  it('duplicates are Already in your budget and nothing else', () => {
    const c = summaryCounts([row('d', { is_duplicate: true, status: 'pending' })]);
    expect(c).toMatchObject({ newRows: 0, alreadyIn: 1, needLook: 0 });
  });

  it('a left-out leg is Left out, not New and not Need a look', () => {
    const c = summaryCounts([row('l', LEFT_OUT)]);
    expect(c).toMatchObject({ newRows: 0, leftOut: 1, needLook: 0, skipped: 0 });
  });

  it('an unsorted pending row is Need a look', () => {
    const c = summaryCounts([row('u', { decided_by: 'none', proposal: { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0 } })]);
    expect(c).toMatchObject({ newRows: 0, needLook: 1 });
  });

  it('a skipped row is Skipped', () => {
    const c = summaryCounts([row('s', { status: 'skipped' })]);
    expect(c).toMatchObject({ skipped: 1, newRows: 0, needLook: 0 });
  });

  it('transfers are counted only for rows kept in the budget', () => {
    const kept = row('t', { proposal: { type: 'transfer', category_id: null, tags: [], flags: ['transfer'], confidence: 1 }, status: 'approved' });
    expect(summaryCounts([kept]).transfers).toBe(1);
    expect(summaryCounts([row('x')]).transfers).toBe(0);
    expect(summaryCounts([row('l', LEFT_OUT)]).transfers).toBe(0);
  });

  it('the five numbers together cover every non-duplicate row once (New + Need a look + Skipped + Left out + Already)', () => {
    const rows = [
      row('a', { status: 'approved' }),
      row('b'),
      row('c', { decided_by: 'none', proposal: { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0 } }),
      row('d', { status: 'skipped' }),
      row('e', LEFT_OUT),
      row('f', { is_duplicate: true }),
    ];
    const c = summaryCounts(rows);
    expect(c).toMatchObject({ newRows: 2, needLook: 1, skipped: 1, leftOut: 1, alreadyIn: 1 });
    expect(c.newRows + c.needLook + c.skipped + c.leftOut + c.alreadyIn).toBe(rows.length);
  });
});

describe('newestApprovedDate', () => {
  it('returns the latest date among approved rows', () => {
    const rows = [row('a', { status: 'approved', date: '2026-03-04' }), row('b', { status: 'approved', date: '2026-03-09' }), row('c', { date: '2026-04-01' })];
    expect(newestApprovedDate(rows)).toBe('2026-03-09');
  });

  it('is null when nothing is approved', () => {
    expect(newestApprovedDate([row('a')])).toBeNull();
  });
});

describe('plainServerMessage (bug 10): no field names in user text', () => {
  it('maps the default account error to plain words', () => {
    expect(plainServerMessage('That account was not found. Pick another account.')).toBe('That account was not found. Pick another account.');
    expect(plainServerMessage('default_account_id is not an account.')).toBe(COPY.pickAccountFirst);
  });

  it('maps the category error to plain words', () => {
    expect(plainServerMessage('category_id is not a category.')).toBe(COPY.pickCategoryAgain);
  });

  it('any other snake_case field name gets the generic line', () => {
    expect(plainServerMessage('Send {"all_pending": true} or row_ids.')).toBe(COPY.genericError);
  });

  it('plain sentences pass through unchanged', () => {
    expect(plainServerMessage('Some approved rows have no account.')).toBe('Some approved rows have no account.');
  });

  it('no user copy string contains a snake_case field name', () => {
    for (const [key, value] of Object.entries(COPY)) {
      if (typeof value === 'string') expect(value, key).not.toMatch(/[a-z]+_[a-z_]+/);
    }
  });
});

describe('warnings (bug 4 and 10): friendly text', () => {
  it('the pdf_truncated line reads in plain words', () => {
    const text = friendlyWarning('pdf_truncated: 55 pages were not read. The statement is longer than 15 AI calls allow.');
    expect(text).not.toMatch(/pdf_truncated/);
    expect(text).toMatch(/pages were not read/);
  });

  it('a skipped-lines count keeps its numbers', () => {
    expect(friendlyWarning('Skipped: 1 row with no readable date.')).toBe('We skipped some lines. 1 row with no readable date.');
  });
});

describe('wording (check 12)', () => {
  it('the "goes to" default text does not end in a full stop (the page adds one)', () => {
    expect(COPY.noAccountMatch.endsWith('.')).toBe(false);
  });

  it('the account prompt says what happens, in plain words (no "let the file decide")', () => {
    expect(COPY.accountPlaceholder).not.toMatch(/Let the file decide|named in the file/);
  });

  it('the approve button text is plain when nothing is ready', () => {
    expect(COPY.approveNone).not.toMatch(/Nothing is ready/);
  });
});
