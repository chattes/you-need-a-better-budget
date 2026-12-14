// Summary facts (shared/summary-facts.ts) and the no-AI summary (shared/plain-summary.ts). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { plainSummary, PLAIN_COPY } from '$lib/domain/plain-summary';
import { buildSummaryFacts, type SummaryData, type SummaryFacts } from '$lib/domain/summary-facts';
import type { Category, Transaction } from '$lib/domain/types';

const FACTS: SummaryFacts = {
  month: '2026-12',
  currency: 'CAD',
  hasData: true,
  incomeCents: 300_000,
  spentCents: 183_700,
  leftCents: 70_000,
  biggestSpending: { name: 'Rent', spentCents: 150_000 },
  overBudget: [{ name: 'Dining', overCents: 5_200, percentPast: 26 }],
  overBudgetCount: 1,
  goals: [{ name: 'Trip fund', percent: 40 }],
  netWorthCents: 480_000
};

describe('plainSummary (no AI)', () => {
  it('says to add statements when there are no transactions at all', () => {
    expect(plainSummary({ ...FACTS, hasData: false })).toBe('Add your statements to see your summary.');
  });

  it('writes 4 or 5 short sentences for a normal month', () => {
    const text = plainSummary(FACTS);
    expect(text).toBe(
      'This month you expect $3,000.00 of income. You spent $1,837.00, and Rent got the most. $700.00 is not budgeted yet. Over budget: Dining, by $52.00. Your goal Trip fund is 40% done.'
    );
    const sentences = text.split(/(?<=\.)\s+/);
    expect(sentences.length).toBeGreaterThanOrEqual(3);
    expect(sentences.length).toBeLessThanOrEqual(5);
  });

  it('handles spending above income', () => {
    const text = plainSummary({ ...FACTS, incomeCents: 100_000, spentCents: 150_000, leftCents: -50_000 });
    expect(text).toContain('You spent $500.00 more than your income.');
    expect(text).not.toContain('not budgeted yet');
  });

  it('handles no income at all', () => {
    const text = plainSummary({ ...FACTS, incomeCents: 0, spentCents: 20_000, leftCents: -20_000, biggestSpending: null });
    expect(text).toContain('You have no income this month yet.');
    expect(text).toContain('You spent $200.00.');
    expect(text).toContain('Your budget is $200.00 more than your income.');
  });

  it('counts several over-budget categories and names the biggest', () => {
    const text = plainSummary({
      ...FACTS,
      overBudget: [
        { name: 'Dining', overCents: 5_200, percentPast: 26 },
        { name: 'Fun', overCents: 1_000, percentPast: 10 }
      ],
      overBudgetCount: 2
    });
    expect(text).toContain('2 spots are over budget. The worst is Dining, by $52.00.');
  });

  it('says nothing is over budget when none is', () => {
    const text = plainSummary({ ...FACTS, overBudget: [], overBudgetCount: 0, goals: [] });
    expect(text).toContain('No category is over budget.');
    expect(text).not.toContain('goal');
  });
});

describe('buildSummaryFacts (same numbers as the Dashboard)', () => {
  const cat = (id: string, name: string, target: number): Category =>
    ({
      id,
      name,
      group_id: null,
      monthly_target: target,
      target_percent: null,
      cadence: 'monthly',
      rollover_mode: 'starts_fresh',
      duration: 'ongoing',
      duration_month: null,
      is_archived: false,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      device_id: 'test',
      deleted_at: null
    }) as unknown as Category;
  const tx = (id: string, date: string, amount: number, category: string | null, extra: Partial<Transaction> = {}) =>
    ({
      id,
      date,
      amount,
      type: amount < 0 ? 'expense' : 'income',
      category_id: category,
      payee_id: 'p',
      account_id: 'a',
      transfer_pair_id: null,
      excluded_from_budget: false,
      is_split: false,
      split_parent_id: null,
      description: 'private note',
      deleted_at: null,
      ...extra
    }) as unknown as Transaction;

  const data: SummaryData = {
    accounts: [
      { id: 'a', name: 'Chequing', type: 'chequing', balance: 100_000, currency: 'CAD', is_closed: false, deleted_at: null } as never
    ],
    groups: [],
    categories: [cat('c1', 'Groceries', 50_000), cat('c2', 'Dining', 10_000), cat('c3', 'Old', 0)],
    transactions: [
      tx('t1', '2026-12-02', 200_000, null),
      tx('t2', '2026-12-03', -20_000, 'c1'),
      tx('t3', '2026-12-04', -15_000, 'c2'),
      tx('t4', '2026-12-05', -999, 'c2', { deleted_at: '2026-12-06T00:00:00.000Z' as never })
    ],
    monthBudgets: [],
    incomePlans: [],
    goals: []
  };

  it('totals income, spent, left and the over-budget list from the shared functions', () => {
    const f = buildSummaryFacts(data, '2026-12', '2026-12-13', 'CAD');
    expect(f.incomeCents).toBe(200_000);
    expect(f.spentCents).toBe(35_000);
    expect(f.leftCents).toBe(200_000 - 60_000);
    expect(f.overBudget).toEqual([{ name: 'Dining', overCents: 5_000, percentPast: 50 }]);
    expect(f.overBudgetCount).toBe(1);
    expect(f.biggestSpending).toEqual({ name: 'Groceries', spentCents: 20_000 });
    expect(f.netWorthCents).toBe(100_000);
    expect(f.hasData).toBe(true);
  });

  it('never carries a transaction description', () => {
    const f = buildSummaryFacts(data, '2026-12', '2026-12-13', 'CAD');
    expect(JSON.stringify(f)).not.toContain('private note');
  });

  it('no transactions means hasData false', () => {
    const f = buildSummaryFacts({ ...data, transactions: [] }, '2026-12', '2026-12-13', 'CAD');
    expect(f.hasData).toBe(false);
    expect(plainSummary(f)).toBe(PLAIN_COPY.empty);
  });
});
