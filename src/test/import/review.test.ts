// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ImportRow } from '$lib/api/import-client';
import {
  countRows,
  decidedLabel,
  flagsOf,
  isLeftOut,
  isReady,
  leftOutReason,
  leftOutRows,
  needsLook,
  pendingCount,
  readyIds,
  rowsForFilter,
} from '$lib/components/import/review';

/** A row the server left out as one leg of a move between own accounts. */
function leftOutRow(id: string, over: Partial<ImportRow> = {}): ImportRow {
  return row(id, {
    status: 'skipped',
    decided_by: 'none',
    proposal: { type: 'transfer', category_id: null, tags: [], flags: [], confidence: 0, internal_pair: true, pair_id: 'other', skip_reason: 'A transfer between your own accounts. Skipped so it is not counted twice.' },
    ...over,
  });
}

function row(id: string, over: Partial<ImportRow> = {}): ImportRow {
  return {
    id,
    source_file: 'a.csv',
    row_no: 1,
    date: '2026-01-02',
    amount_cents: -500,
    description_raw: 'X',
    payee_clean: 'x',
    payee_name: 'X',
    is_duplicate: false,
    decided_by: 'rule',
    proposal: { type: 'expense', category_id: 'c1', tags: [], flags: [], confidence: 0.9 },
    status: 'pending',
    account_id: 'a1',
    ...over,
  };
}

describe('isReady', () => {
  it('is true for a rule or user decision that is pending and not a duplicate', () => {
    expect(isReady(row('1'))).toBe(true);
    expect(isReady(row('2', { decided_by: 'user' }))).toBe(true);
  });

  it('needs AI confidence of at least 0.6', () => {
    expect(isReady(row('3', { decided_by: 'ai', proposal: { type: 'expense', category_id: 'c', tags: [], flags: [], confidence: 0.59 } }))).toBe(false);
    expect(isReady(row('4', { decided_by: 'ai', proposal: { type: 'expense', category_id: 'c', tags: [], flags: [], confidence: 0.6 } }))).toBe(true);
  });

  it('is false for duplicates, approved rows and undecided rows', () => {
    expect(isReady(row('5', { is_duplicate: true }))).toBe(false);
    expect(isReady(row('6', { status: 'approved' }))).toBe(false);
    expect(isReady(row('7', { decided_by: 'none' }))).toBe(false);
  });
});

describe('needsLook and pendingCount', () => {
  it('a pending undecided row needs a look and counts as pending', () => {
    const r = row('1', { decided_by: 'none' });
    expect(needsLook(r)).toBe(true);
    expect(pendingCount([r])).toBe(1);
  });

  it('a duplicate never counts as pending', () => {
    expect(pendingCount([row('1', { is_duplicate: true, status: 'pending' })])).toBe(0);
  });
});

describe('countRows', () => {
  it('splits rows into ready, needs a look, already in budget, transfers, and statuses', () => {
    const rows = [
      row('a'), // ready
      row('b', { decided_by: 'none' }), // needs look
      row('c', { is_duplicate: true }), // already in budget
      row('d', { proposal: { type: 'transfer', category_id: null, tags: [], flags: ['transfer'], confidence: 0.9 }, decided_by: 'rule' }), // ready transfer
      row('e', { status: 'approved' }),
      row('f', { status: 'skipped' }),
    ];
    expect(countRows(rows)).toEqual({ ready: 2, needsLook: 1, alreadyIn: 1, transfers: 1, leftOut: 0, pending: 3, approved: 1, skipped: 1 });
  });

  it('counts left-out legs apart: not in transfers, not in skipped, not in pending', () => {
    const rows = [row('a'), leftOutRow('l1'), leftOutRow('l2'), row('l3', { status: 'skipped' })];
    const c = countRows(rows);
    expect(c.leftOut).toBe(2);
    expect(c.transfers).toBe(0);
    expect(c.skipped).toBe(1); // only the user's own skip, not the two left-out legs
    expect(c.pending).toBe(1);
  });

  it('a left-out leg that is also a duplicate counts as already in budget only', () => {
    const c = countRows([leftOutRow('d', { is_duplicate: true })]);
    expect(c.alreadyIn).toBe(1);
    expect(c.leftOut).toBe(0);
  });

  it('a card payment flag counts as a transfer', () => {
    const r = row('x', { proposal: { type: 'expense', category_id: null, tags: [], flags: ['credit_card_payment'], confidence: 0.9 } });
    expect(countRows([r]).transfers).toBe(1);
  });
});

describe('rowsForFilter', () => {
  const rows = [
    row('ready'),
    row('look', { decided_by: 'none' }),
    row('flag', { proposal: { type: 'income', category_id: 'c', tags: [], flags: ['income'], confidence: 0.9 } }),
    row('dupe', { is_duplicate: true, proposal: { type: 'income', category_id: 'c', tags: [], flags: ['income'], confidence: 0.9 } }),
  ];

  it('needs shows only pending rows that are not ready', () => {
    expect(rowsForFilter(rows, 'needs').map((r) => r.id)).toEqual(['look']);
  });

  it('all shows every non-duplicate row', () => {
    expect(rowsForFilter(rows, 'all').map((r) => r.id)).toEqual(['ready', 'look', 'flag']);
  });

  it('flagged shows non-duplicate rows with at least one flag', () => {
    expect(rowsForFilter(rows, 'flagged').map((r) => r.id)).toEqual(['flag']);
  });

  it('duplicates never appear in any filter', () => {
    for (const f of ['needs', 'all', 'flagged'] as const) {
      expect(rowsForFilter(rows, f).some((r) => r.id === 'dupe')).toBe(false);
    }
  });

  it('left-out legs never appear in any filter (they have their own section)', () => {
    const withLeft = [...rows, leftOutRow('left')];
    for (const f of ['needs', 'all', 'flagged'] as const) {
      expect(rowsForFilter(withLeft, f).some((r) => r.id === 'left')).toBe(false);
    }
    expect(rowsForFilter(withLeft, 'all').map((r) => r.id)).toEqual(['ready', 'look', 'flag']);
  });
});

describe('left-out rows', () => {
  it('isLeftOut needs skipped status, the internal_pair flag, and no duplicate flag', () => {
    expect(isLeftOut(leftOutRow('a'))).toBe(true);
    expect(isLeftOut(leftOutRow('b', { status: 'pending' }))).toBe(false);
    expect(isLeftOut(row('c', { status: 'skipped' }))).toBe(false);
    expect(isLeftOut(leftOutRow('d', { is_duplicate: true }))).toBe(false);
  });

  it('leftOutRows returns only the left-out legs, in order', () => {
    const rows = [row('a'), leftOutRow('b'), row('c', { status: 'skipped' }), leftOutRow('d')];
    expect(leftOutRows(rows).map((r) => r.id)).toEqual(['b', 'd']);
    expect(leftOutRows([row('x')])).toEqual([]);
  });

  it('leftOutReason returns the server reason, or null when there is none', () => {
    expect(leftOutReason(leftOutRow('a'))).toBe('A transfer between your own accounts. Skipped so it is not counted twice.');
    expect(leftOutReason(leftOutRow('b', { proposal: { type: 'transfer', category_id: null, tags: [], flags: [], confidence: 0, skip_reason: '  ' } }))).toBeNull();
    expect(leftOutReason(row('c'))).toBeNull();
  });
});

describe('readyIds, flagsOf, decidedLabel', () => {
  it('readyIds returns only ready rows', () => {
    expect(readyIds([row('1'), row('2', { decided_by: 'none' })])).toEqual(['1']);
  });

  it('flagsOf ignores non-text entries', () => {
    const r = row('x', { proposal: { type: 'expense', category_id: null, tags: [], flags: ['refund', 7 as unknown as string], confidence: 1 } });
    expect(flagsOf(r)).toEqual(['refund']);
  });

  it('decidedLabel reads unknown values as none', () => {
    expect(decidedLabel(row('x', { decided_by: 'ai' }))).toBe('ai');
    expect(decidedLabel(row('y', { decided_by: 'weird' }))).toBe('none');
  });
});
