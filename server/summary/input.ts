// The fixed, small input the summary AI reads (plan 5.7, 10). Built from the same shared functions as the
// Dashboard. It holds totals, category names that are over budget, category names with spending and no budget,
// goal names and net worth.
// It never holds transaction descriptions, payee names, account names or notes.
import type { DatabaseSync } from 'node:sqlite';
import { formatCents } from '../../shared/money.ts';
import { buildSummaryFacts, type SummaryData, type SummaryFacts } from '../../shared/summary-facts.ts';
import type { Account } from '../../shared/types.ts';
import { canonicalJson } from './cache.ts';

/** The AI input JSON may not be longer than this many characters. */
export const SUMMARY_INPUT_MAX_CHARS = 2000;

/** Live rows (deleted_at IS NULL) from one table, parsed from the `data` JSON. The id comes from the column. */
function rowsOf<T>(db: DatabaseSync, table: string): T[] {
  // The table names are fixed strings in this file. No input reaches this SQL.
  const rows = db.prepare(`SELECT id, data FROM ${table} WHERE deleted_at IS NULL`).all();
  return rows.map((r) => ({ ...(JSON.parse(String(r.data)) as object), id: String(r.id) }) as T);
}

/** The rows the facts need. Payees are not loaded: nothing here can carry a payee name. */
export function loadSummaryData(db: DatabaseSync): SummaryData {
  return {
    accounts: rowsOf<Account>(db, 'accounts'),
    groups: rowsOf(db, 'groups'),
    categories: rowsOf(db, 'categories'),
    transactions: rowsOf(db, 'transactions'),
    monthBudgets: rowsOf(db, 'month_budgets'),
    incomePlans: rowsOf(db, 'income_plan'),
    goals: rowsOf(db, 'goals')
  };
}

/** The facts for the month of `today` (YYYY-MM-DD, the user's day). Same currency rule as the chat. */
export function loadSummaryFacts(db: DatabaseSync, today: string): SummaryFacts {
  const data = loadSummaryData(db);
  const currency =
    data.accounts.find((a) => typeof a.currency === 'string' && a.currency !== '')?.currency ?? 'CAD';
  return buildSummaryFacts(data, today.slice(0, 7), today, currency);
}

/** Money as text with the currency, the way the Dashboard shows it. */
function money(cents: number, currency: string): string {
  return formatCents(cents, currency, 'en-CA');
}

function inputWith(
  facts: SummaryFacts,
  over: Array<{ name: string; over: string; percent_past: number }>,
  unbudgeted: Array<{ name: string; spent: string }>,
  goals: Array<{ name: string; percent_done: number }>
): Record<string, unknown> {
  const c = facts.currency;
  return {
    month: facts.month,
    currency: c,
    has_data: facts.hasData,
    income: money(facts.incomeCents, c),
    spent: money(facts.spentCents, c),
    left_to_budget: money(facts.leftCents, c),
    over_planned: money(facts.overPlannedCents, c),
    biggest_spending: facts.biggestSpending
      ? { name: facts.biggestSpending.name, spent: money(facts.biggestSpending.spentCents, c) }
      : null,
    over_budget_count: facts.overBudgetCount,
    over_budget: over,
    unbudgeted_count: facts.unbudgetedCount,
    unbudgeted,
    goals,
    net_worth: money(facts.netWorthCents, c)
  };
}

/**
 * The AI input for one set of facts. Money is text with the currency. The JSON is kept at or under
 * SUMMARY_INPUT_MAX_CHARS: goal rows, then over-budget rows, are dropped from the end when it is too long.
 */
export function summaryInputOf(facts: SummaryFacts): Record<string, unknown> {
  const c = facts.currency;
  let over = facts.overBudget.map((o) => ({
    name: o.name,
    over: money(o.overCents, c),
    percent_past: o.percentPast
  }));
  let unbudgeted = facts.unbudgeted.map((u) => ({ name: u.name, spent: money(u.spentCents, c) }));
  let goals = facts.goals.map((g) => ({ name: g.name, percent_done: g.percent }));
  let input = inputWith(facts, over, unbudgeted, goals);
  while (canonicalJson(input).length > SUMMARY_INPUT_MAX_CHARS) {
    if (goals.length > 0) goals = goals.slice(0, -1);
    else if (unbudgeted.length > 0) unbudgeted = unbudgeted.slice(0, -1);
    else if (over.length > 0) over = over.slice(0, -1);
    else break;
    input = inputWith(facts, over, unbudgeted, goals);
  }
  return input;
}
