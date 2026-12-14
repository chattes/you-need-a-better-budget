// Summary facts (shared/summary-facts.ts) and the no-AI summary (shared/plain-summary.ts). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { plainSummary, PLAIN_COPY } from '$lib/domain/plain-summary';
import { buildSummaryFacts, isUnbudgeted, type SummaryData, type SummaryFacts } from '$lib/domain/summary-facts';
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
  unbudgeted: [],
  unbudgetedCount: 0,
  goals: [{ name: 'Trip fund', percent: 40 }],
  netWorthCents: 480_000,
  overPlannedCents: 0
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
    const text = plainSummary({ ...FACTS, incomeCents: 100_000, spentCents: 150_000, leftCents: 0 });
    expect(text).toContain('You spent $500.00 more than your income.');
    expect(text).not.toContain('not budgeted yet');
  });

  it('handles no income at all', () => {
    const text = plainSummary({
      ...FACTS,
      incomeCents: 0,
      spentCents: 20_000,
      leftCents: 0,
      overPlannedCents: 20_000,
      biggestSpending: null
    });
    expect(text).toContain('You have no income this month yet.');
    expect(text).toContain('You spent $200.00.');
    expect(text).toContain('You planned $200.00 more than you earn.');
  });

  it('says how much more the plan asks for than the income, and never shows a negative left', () => {
    const text = plainSummary({ ...FACTS, incomeCents: 100_000, spentCents: 50_000, leftCents: 0, overPlannedCents: 50_000 });
    expect(text).toContain('You planned $500.00 more than you earn.');
    expect(text).not.toContain('-');
    expect(text).not.toContain('not budgeted yet');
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
  const cat = (id: string, name: string, target: number, extra: Partial<Category> = {}): Category =>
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
      deleted_at: null,
      ...extra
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

  it('left to budget is never below zero; the overshoot is over_planned (planned minus income)', () => {
    const f = buildSummaryFacts({ ...data, categories: [cat('c9', 'Big', 250_000)] }, '2026-12', '2026-12-13', 'CAD');
    expect(f.incomeCents).toBe(200_000);
    expect(f.leftCents).toBe(0);
    expect(f.overPlannedCents).toBe(50_000);
  });

  it('over-budget amount is minus Available: a rollover of $100, budget $100, spent $250 is over by $50', () => {
    const data2: SummaryData = {
      ...data,
      categories: [cat('c9', 'Fun', 10_000, { rollover_mode: 'rolls_over', created_at: '2026-11-01T00:00:00.000Z' } as never)],
      transactions: [tx('x1', '2026-12-10', -25_000, 'c9')]
    };
    const f = buildSummaryFacts(data2, '2026-12', '2026-12-13', 'CAD');
    expect(f.overBudget).toEqual([{ name: 'Fun', overCents: 5_000, percentPast: 50 }]);
  });

  it('no transactions means hasData false', () => {
    const f = buildSummaryFacts({ ...data, transactions: [] }, '2026-12', '2026-12-13', 'CAD');
    expect(f.hasData).toBe(false);
    expect(plainSummary(f)).toBe(PLAIN_COPY.empty);
  });
});

// Hand-computed month (December 2026). Expected values below are worked out by hand, not by the code under test.
//   Income (type income, live): 2,000.00                                  -> incomeCents 200000
//   Spent: groceries 200.00 + dining card 150.00 + split children 100.00 + 200.00 + Fun 250.00 = 900.00
//          NOT counted: refund +50.00, transfer pair 400.00, split parent 300.00, deleted 99.99 -> spentCents 90000
//   Budgeted: groceries 500.00 + dining 100.00 + fun 100.00 + car 0 = 700.00 -> left 1,300.00, over_planned 0
//   Fun rolls over: Nov budget 100.00 with no spend -> carried 100.00; Dec available 100 + 100 - 250 = -50.00
//   Car: budget 0, no carried money, spent 200.00 -> NOT over budget. It is "spent with no budget set" (unbudgeted).
//        Its Available is -200.00, but that is not an overspend: the person never set a budget for it.
//   Dining available 100 - 150 = -50.00 (over 50.00, 50 percent); Groceries available 500 - 300 = 200.00 (not over)
//   Net worth: chequing 1,000.00 - Visa owed 200.00 = 800.00; the closed savings 500.00 is left out.
describe('isUnbudgeted: no budget set is not an overspend', () => {
  it('budget 0, no carried money, some spending: unbudgeted', () => {
    expect(isUnbudgeted(0, 0, 8_731)).toBe(true);
  });
  it('a budget is set: not unbudgeted (even when over)', () => {
    expect(isUnbudgeted(10_000, 0, 15_000)).toBe(false);
  });
  it('carried money is set: not unbudgeted', () => {
    expect(isUnbudgeted(0, 10_000, 15_000)).toBe(false);
  });
  it('no spending: not unbudgeted', () => {
    expect(isUnbudgeted(0, 0, 0)).toBe(false);
  });
  it('negative carried money (owed from last month) is a real overspend, not unbudgeted', () => {
    expect(isUnbudgeted(0, -5_000, 8_731)).toBe(false);
  });
});

describe('summary facts: money rules, hand-computed', () => {
  const acct = (id: string, name: string, type: string, balance: number, is_closed: boolean) =>
    ({ id, name, type, balance, currency: 'CAD', is_closed, deleted_at: null }) as never;
  const cat = (id: string, name: string, target: number, extra: Partial<Category> = {}): Category =>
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
      deleted_at: null,
      ...extra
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

  const month: SummaryData = {
    accounts: [acct('a', 'Chequing', 'chequing', 100_000, false), acct('card', 'Visa', 'credit_card', -20_000, false), acct('old', 'Old savings', 'savings', 50_000, true)],
    groups: [],
    categories: [
      cat('c1', 'Groceries', 50_000),
      cat('c2', 'Dining', 10_000),
      cat('c4', 'Fun', 10_000, { rollover_mode: 'rolls_over', created_at: '2026-11-01T00:00:00.000Z' }),
      cat('c5', 'Car', 0)
    ],
    transactions: [
      tx('m1', '2026-12-02', 200_000, null, { type: 'income' }),
      tx('m2', '2026-12-03', -20_000, 'c1'),
      tx('m3', '2026-12-04', -15_000, 'c2', { account_id: 'card' }),
      tx('m4', '2026-12-05', 5_000, 'c1', { type: 'refund', account_id: 'card' }),
      tx('m5', '2026-12-06', -40_000, null, { type: 'transfer', transfer_pair_id: 'pair-1' }),
      tx('m6', '2026-12-06', 40_000, null, { type: 'transfer', transfer_pair_id: 'pair-1', account_id: 'card' }),
      tx('m7', '2026-12-07', -30_000, null, { is_split: true, account_id: 'card' }),
      tx('m7a', '2026-12-07', -10_000, 'c1', { split_parent_id: 'm7', account_id: 'card' }),
      tx('m7b', '2026-12-07', -20_000, 'c5', { split_parent_id: 'm7', account_id: 'card' }),
      tx('m8', '2026-12-08', -9_999, 'c1', { deleted_at: '2026-12-09T00:00:00.000Z' as never }),
      tx('m9', '2026-12-10', -25_000, 'c4')
    ],
    monthBudgets: [],
    incomePlans: [],
    goals: []
  };

  it('spent, income, left and the over-budget list match the hand totals', () => {
    const f = buildSummaryFacts(month, '2026-12', '2026-12-13', 'CAD');
    expect(f.incomeCents).toBe(200_000);
    expect(f.spentCents).toBe(90_000);
    expect(f.leftCents).toBe(130_000);
    expect(f.overPlannedCents).toBe(0);
    expect(f.biggestSpending).toEqual({ name: 'Groceries', spentCents: 30_000 });
    // Car has no budget, so it is not an overspend. Dining and Fun are the real over-budget rows.
    expect(f.overBudget).toEqual([
      { name: 'Dining', overCents: 5_000, percentPast: 50 },
      { name: 'Fun', overCents: 5_000, percentPast: 50 }
    ]);
    expect(f.overBudgetCount).toBe(2);
  });

  it('Car (no budget, no carried money, 200.00 spent) is unbudgeted, not over budget', () => {
    const f = buildSummaryFacts(month, '2026-12', '2026-12-13', 'CAD');
    expect(f.unbudgeted).toEqual([{ name: 'Car', spentCents: 20_000 }]);
    expect(f.unbudgetedCount).toBe(1);
    expect(f.overBudget.map((o) => o.name)).not.toContain('Car');
  });

  it('the no-AI sentences say "spent with no budget set", not "over budget", for Car', () => {
    const text = plainSummary(buildSummaryFacts(month, '2026-12', '2026-12-13', 'CAD'));
    expect(text).toBe(
      'This month you expect $2,000.00 of income. You spent $900.00, and Groceries got the most. $1,300.00 is not budgeted yet. 2 spots are over budget. The worst is Dining, by $50.00. Car has $200.00 spent with no budget set.'
    );
    expect(text).not.toMatch(/Car.*over budget/);
  });

  it('a category with a budget and spending above it is over budget, not unbudgeted', () => {
    const f = buildSummaryFacts(
      { ...month, categories: [cat('c2', 'Dining', 10_000)], transactions: [tx('d1', '2026-12-03', -15_000, 'c2')] },
      '2026-12',
      '2026-12-13',
      'CAD'
    );
    expect(f.overBudget).toEqual([{ name: 'Dining', overCents: 5_000, percentPast: 50 }]);
    expect(f.unbudgeted).toEqual([]);
  });

  it('net worth counts open accounts only: 1,000.00 minus 200.00 owed', () => {
    expect(buildSummaryFacts(month, '2026-12', '2026-12-13', 'CAD').netWorthCents).toBe(80_000);
  });

  it('a soft-deleted row is left out of every total', () => {
    const withoutDeleted = { ...month, transactions: month.transactions.filter((t) => t.id !== 'm8') };
    expect(buildSummaryFacts(withoutDeleted, '2026-12', '2026-12-13', 'CAD')).toEqual(
      buildSummaryFacts(month, '2026-12', '2026-12-13', 'CAD')
    );
  });
});
