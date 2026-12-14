// Facts behind the dashboard money summary (plan 5.7 and 10). Pure: every number comes from the
// shared budget, goal, net worth and report functions, the same ones the Dashboard page uses.
// The server builds these facts from its database (AI input and no-AI text). The browser builds them
// from its own stores (no-AI text when there is no key, or in sample mode). No transaction
// descriptions or payee names are ever put in here.
import {
  budgetProgress,
  carriedBalance,
  categoryAvailable,
  categoryBudget,
  categorySpent,
  plannedIncome,
  spentInMonth,
  totalBudgeted
} from './budget.ts';
import { calculateSavingsProgress } from './goals.ts';
import { snapshot } from './net-worth.ts';
import { spendingBreakdown } from './reports.ts';
import type { Account, Category, CategoryGroup, Goal, IncomePlan, MonthBudget, Transaction } from './types.ts';

/** How many over-budget categories the summary lists (biggest first). */
export const SUMMARY_MAX_OVER = 5;
/** How many unbudgeted categories the summary lists (biggest spending first). */
export const SUMMARY_MAX_UNBUDGETED = 5;
/** How many goals the summary lists. */
export const SUMMARY_MAX_GOALS = 5;
/** Names longer than this are cut. Keeps the AI input small. */
export const SUMMARY_NAME_CHARS = 40;

/** The raw rows the facts are built from. Deleted rows may be in the arrays: they are skipped. */
export interface SummaryData {
  accounts: Account[];
  groups: CategoryGroup[];
  categories: Category[];
  transactions: Transaction[];
  monthBudgets: MonthBudget[];
  incomePlans: IncomePlan[];
  goals: Goal[];
}

export interface OverBudgetFact {
  name: string;
  /** How much over, in cents: the money below zero in Available (the Budget page's number). Always above zero. */
  overCents: number;
  /** How far past the budget, in whole percent. */
  percentPast: number;
}

/** A category with spending but no budget set. Not an overspend. */
export interface UnbudgetedFact {
  name: string;
  /** Spent in the month, in cents. Always above zero. */
  spentCents: number;
}

/**
 * True when a category has no budget set: budget 0, no carried money, and some spending.
 * The Budget page shows its Available below zero, but that is not an overspend.
 */
export function isUnbudgeted(budget: number, carried: number, spent: number): boolean {
  return budget === 0 && carried === 0 && spent > 0;
}

export interface SummaryFacts {
  /** The month the numbers are for, YYYY-MM. */
  month: string;
  currency: string;
  /** False when no live transaction exists at all. */
  hasData: boolean;
  /** Planned income for the month, in cents. */
  incomeCents: number;
  /** Spent in the month, in cents. */
  spentCents: number;
  /** Planned income minus total budgeted, never below zero (the Budget page's "Left to budget"). */
  leftCents: number;
  /** Total budgeted minus planned income, never below zero. Above zero when the plan asks for more than the income. */
  overPlannedCents: number;
  /** The category with the most spending this month, or null when nothing was spent. */
  biggestSpending: { name: string; spentCents: number } | null;
  /** Categories whose available money is below zero, with a budget set. Biggest overspend first. At most SUMMARY_MAX_OVER. */
  overBudget: OverBudgetFact[];
  /** Every over-budget category, not only the listed ones. */
  overBudgetCount: number;
  /** Categories with spending and no budget set. Not counted as over budget. Biggest spending first. */
  unbudgeted: UnbudgetedFact[];
  /** Every unbudgeted category, not only the listed ones. */
  unbudgetedCount: number;
  /** Live goals, in name order. At most SUMMARY_MAX_GOALS. */
  goals: Array<{ name: string; percent: number }>;
  /** Net worth today, in cents. */
  netWorthCents: number;
}

/** Plain code-unit order, so the result is the same on every machine. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clip(name: string): string {
  return Array.from(name.trim()).slice(0, SUMMARY_NAME_CHARS).join('');
}

/** First and last day of a YYYY-MM month. */
function monthBounds(month: string): { start: string; end: string } {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, '0')}` };
}

/**
 * Builds the summary facts for one month. `today` (YYYY-MM-DD) only sets the goal clock.
 * The currency is passed in: the caller reads it from the accounts the same way the Dashboard does.
 */
export function buildSummaryFacts(
  data: SummaryData,
  month: string,
  today: string,
  currency: string
): SummaryFacts {
  const live = data.categories.filter((c) => !c.is_archived && !c.deleted_at);
  const planFor = (m: string) => plannedIncome(data.incomePlans, data.transactions, m);
  const planned = planFor(month);
  const spent = spentInMonth(data.transactions, month);
  const budgeted = totalBudgeted(live, month, data.monthBudgets, planned);

  const over: OverBudgetFact[] = [];
  const unbudgeted: UnbudgetedFact[] = [];
  for (const c of live) {
    const budget = categoryBudget(c, month, data.monthBudgets, planned);
    const carried = carriedBalance(c, data.transactions, data.monthBudgets, month, planFor);
    const available = categoryAvailable(c, data.transactions, data.monthBudgets, month, planned, carried);
    const spentHere = categorySpent(data.transactions, c.id, month);
    if (isUnbudgeted(budget, carried, spentHere)) {
      unbudgeted.push({ name: clip(c.name), spentCents: spentHere });
      continue;
    }
    if (available >= 0) continue;
    // Over = the money below zero in Available. It includes carried money, so it matches the Budget page.
    const overCents = -available;
    const percentPast = budget > 0 ? Math.round((overCents / budget) * 100) : 100;
    over.push({ name: clip(c.name), overCents, percentPast });
  }
  over.sort((a, b) => b.overCents - a.overCents || byText(a.name, b.name));
  unbudgeted.sort((a, b) => b.spentCents - a.spentCents || byText(a.name, b.name));

  const bounds = monthBounds(month);
  const breakdown = spendingBreakdown(
    data.transactions,
    data.categories,
    data.groups.map((g) => ({ id: g.id, name: g.name })),
    bounds,
    'category'
  );
  const top = breakdown[0];

  const asOf = new Date(`${today}T00:00:00Z`);
  const goals = data.goals
    .filter((g) => !g.deleted_at)
    .map((g) => ({ name: clip(g.name), percent: Math.round(calculateSavingsProgress(g, asOf).percent) }))
    .sort((a, b) => byText(a.name, b.name))
    .slice(0, SUMMARY_MAX_GOALS);

  const progress = budgetProgress(budgeted, planned);
  return {
    month,
    currency,
    hasData: data.transactions.some((t) => !t.deleted_at),
    incomeCents: planned,
    spentCents: spent,
    leftCents: progress.left,
    overPlannedCents: progress.over,
    biggestSpending: top && top.amount > 0 ? { name: clip(top.name), spentCents: top.amount } : null,
    overBudget: over.slice(0, SUMMARY_MAX_OVER),
    overBudgetCount: over.length,
    unbudgeted: unbudgeted.slice(0, SUMMARY_MAX_UNBUDGETED),
    unbudgetedCount: unbudgeted.length,
    goals,
    netWorthCents: snapshot(data.accounts, today).net_worth
  };
}
