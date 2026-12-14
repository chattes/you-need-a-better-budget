// Read-only tools for the budget chat (plan section 9). The model never does money math:
// every amount leaves as integer cents plus a `display` string made by formatCents.
// Numbers come from the shared domain functions (shared/), the same ones the browser uses.
// No tool writes data. Every query is a fixed SQL text with no input in it.
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  budgetProgress,
  carriedBalance,
  goalEstimate,
  categoryAvailable,
  categoryBudget,
  categorySpent,
  overBudget,
  plannedIncome,
  receivedIncome,
  remaining,
  setAside,
  spentInMonth,
  totalBudgeted
} from '../../shared/budget.ts';
import { calculateDebtPayoffPlan, calculateSavingsProgress } from '../../shared/goals.ts';
import { formatCents } from '../../shared/money.ts';
import { snapshot } from '../../shared/net-worth.ts';
import { budgetTroubleSpots, earnedSpentSaved, spendingBreakdown } from '../../shared/reports.ts';
import { isSplitParent } from '../../shared/splits.ts';
import type {
  Account,
  Category,
  CategoryGroup,
  Goal,
  IncomePlan,
  MonthBudget,
  Payee,
  Transaction
} from '../../shared/types.ts';

/** Plan 9: a tool result holds at most 50 rows and 4,000 characters. */
export const MAX_ROWS = 50;
export const MAX_RESULT_CHARS = 4000;

/** Error text the model may see. Never holds input values or data from the database. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export interface ToolContext {
  db: DatabaseSync;
  now: Date;
  /** The user's local day, YYYY-MM-DD. "Today", "this month" and default dates come from here. */
  today: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  schema: z.ZodType;
  /** Runs with input that already passed the schema. Returns a small JSON object. */
  run: (input: unknown, ctx: ToolContext) => Record<string, unknown>;
}

export type ToolOutcome =
  { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

// ---------- schemas (single source: the provider's JSON Schema is derived from these) ----------

const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM.');
const DAY = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Use YYYY-MM-DD.');
const NAME = z.string().max(80);
const CENTS = z.number().int().min(-100_000_000_000).max(100_000_000_000);

const SCHEMAS = {
  get_summary: z.strictObject({ month: MONTH }),
  spending_by_category: z.strictObject({
    start: DAY,
    end: DAY,
    limit: z.number().int().min(1).max(30).default(10)
  }),
  list_transactions: z.strictObject({
    start: DAY,
    end: DAY,
    category_name: NAME.optional(),
    payee_contains: NAME.optional(),
    min_cents: CENTS.optional(),
    max_cents: CENTS.optional(),
    limit: z.number().int().min(1).max(50).default(20)
  }),
  budget_status: z.strictObject({ month: MONTH, category_name: NAME.optional() }),
  goals_progress: z.strictObject({}),
  net_worth: z.strictObject({ months_back: z.number().int().min(0).max(36).default(0) }),
  can_i_afford: z.strictObject({
    amount_cents: z.number().int().min(1).max(100_000_000_000),
    category_name: NAME.optional()
  }),
  explain_remaining: z.strictObject({ month: MONTH, category_name: NAME.optional() })
} as const;

// ---------- data loading ----------

interface BudgetData {
  currency: string;
  accounts: Account[];
  groups: CategoryGroup[];
  categories: Category[];
  transactions: Transaction[];
  monthBudgets: MonthBudget[];
  incomePlans: IncomePlan[];
  goals: Goal[];
  payees: Map<string, string>;
}

/** Live rows (deleted_at IS NULL) from one table, parsed from the `data` JSON. The id comes from the column. */
function rowsOf<T>(db: DatabaseSync, table: string): T[] {
  // The table names are fixed strings in this file. No input reaches this SQL.
  const rows = db.prepare(`SELECT id, data FROM ${table} WHERE deleted_at IS NULL`).all();
  return rows.map((r) => ({ ...(JSON.parse(String(r.data)) as object), id: String(r.id) }) as T);
}

function loadData(db: DatabaseSync): BudgetData {
  const accounts = rowsOf<Account>(db, 'accounts');
  const payees = new Map(rowsOf<Payee>(db, 'payees').map((p) => [p.id, p.name]));
  return {
    currency:
      accounts.find((a) => typeof a.currency === 'string' && a.currency !== '')?.currency ?? 'CAD',
    accounts,
    groups: rowsOf<CategoryGroup>(db, 'groups'),
    categories: rowsOf<Category>(db, 'categories'),
    transactions: rowsOf<Transaction>(db, 'transactions'),
    monthBudgets: rowsOf<MonthBudget>(db, 'month_budgets'),
    incomePlans: rowsOf<IncomePlan>(db, 'income_plan'),
    goals: rowsOf<Goal>(db, 'goals'),
    payees
  };
}

// ---------- helpers ----------

function money(cents: number, currency: string) {
  return { cents, display: formatCents(cents, currency, 'en-CA') };
}

const CLIENT_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The user's day for one chat turn. The browser sends its local date as `client_date` (YYYY-MM-DD).
 * It is used only if it is well formed, is a real date, and is within one day of the server's UTC date.
 * Otherwise the server's UTC date is used.
 */
export function chatToday(clientDate: string | null | undefined, now: Date): string {
  const utcDay = now.toISOString().slice(0, 10);
  if (typeof clientDate !== 'string' || !CLIENT_DATE.test(clientDate)) return utcDay;
  const ms = Date.parse(`${clientDate}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== clientDate) return utcDay;
  const gapDays = Math.abs(ms - Date.parse(`${utcDay}T00:00:00Z`)) / 86_400_000;
  return gapDays <= 1 ? clientDate : utcDay;
}

/** UTC midnight of a YYYY-MM-DD day (the shape the goal helpers read). */
function dayAsDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

/** YYYY-MM plus n months (n ≥ 0). */
function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1 + n, 1)).toISOString().slice(0, 7);
}

/** The currency of the first live account, or CAD. Used for display strings and the system prompt. */
export function currencyOf(db: DatabaseSync): string {
  return loadData(db).currency;
}

function monthRange(month: string): { start: string; end: string } {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(last).padStart(2, '0')}` };
}

function checkRange(start: string, end: string): void {
  if (start > end) throw new ToolInputError('The start date must be on or before the end date.');
}

function liveCategories(data: BudgetData): Category[] {
  return data.categories.filter((c) => !c.is_archived);
}

function findCategory(data: BudgetData, name: string): Category | undefined {
  const wanted = name.trim().toLowerCase();
  return liveCategories(data).find((c) => c.name.trim().toLowerCase() === wanted);
}

function groupName(data: BudgetData, groupId: string | null): string {
  if (!groupId) return '';
  return data.groups.find((g) => g.id === groupId)?.name ?? '';
}

/**
 * Keeps at most MAX_ROWS rows and MAX_RESULT_CHARS characters. Sets truncated when rows were left out.
 * Other keys of `extra` are always kept.
 */
function capped<T>(rows: T[], extra: Record<string, unknown>): Record<string, unknown> {
  let list = rows.slice(0, MAX_ROWS);
  let truncated = rows.length > MAX_ROWS;
  let out: Record<string, unknown> = { ...extra, rows: list, truncated };
  while (JSON.stringify(out).length > MAX_RESULT_CHARS && list.length > 0) {
    list = list.slice(0, -1);
    truncated = true;
    out = { ...extra, rows: list, truncated };
  }
  return out;
}

function plannedFor(data: BudgetData, month: string): number {
  return plannedIncome(data.incomePlans, data.transactions, month);
}

// ---------- tools ----------

const getSummary: ToolSpec = {
  name: 'get_summary',
  description:
    'Money earned, spent and saved in one month. Amounts are in display strings and cents.',
  schema: SCHEMAS.get_summary,
  run: (input, ctx) => {
    const { month } = input as z.infer<typeof SCHEMAS.get_summary>;
    const data = loadData(ctx.db);
    const range = monthRange(month);
    const es = earnedSpentSaved(data.transactions, data.accounts, range);
    return {
      month,
      range,
      earned: money(es.earned, data.currency),
      spent: money(es.spent, data.currency),
      saved: money(es.saved, data.currency),
      planned_income: money(plannedFor(data, month), data.currency)
    };
  }
};

const spendingByCategory: ToolSpec = {
  name: 'spending_by_category',
  description: 'Money spent per category in a date range. Leaves out transfers and income.',
  schema: SCHEMAS.spending_by_category,
  run: (input, ctx) => {
    const { start, end, limit } = input as z.infer<typeof SCHEMAS.spending_by_category>;
    checkRange(start, end);
    const data = loadData(ctx.db);
    const period = { start, end };
    const total = earnedSpentSaved(data.transactions, data.accounts, period).spent;
    const rows = spendingBreakdown(
      data.transactions,
      data.categories,
      data.groups.map((g) => ({ id: g.id, name: g.name })),
      period,
      'category'
    ).slice(0, limit);
    const listed = rows.map((r) => ({ name: r.name, spent: money(r.amount, data.currency) }));
    const shownTotal = rows.reduce((sum, r) => sum + r.amount, 0);
    return capped(listed, {
      range: period,
      total_spent: money(total, data.currency),
      spent_not_in_list: money(total - shownTotal, data.currency)
    });
  }
};

const listTransactions: ToolSpec = {
  name: 'list_transactions',
  description:
    'Transactions in a date range, newest first. Filters: category name, text in the payee or description, and amount range. Amount filters use the size of the amount, without the sign.',
  schema: SCHEMAS.list_transactions,
  run: (input, ctx) => {
    const p = input as z.infer<typeof SCHEMAS.list_transactions>;
    checkRange(p.start, p.end);
    const data = loadData(ctx.db);
    const categoryId =
      p.category_name !== undefined ? (findCategory(data, p.category_name)?.id ?? '') : null;
    const needle = p.payee_contains?.trim().toLowerCase();
    const accountNames = new Map(data.accounts.map((a) => [a.id, a.name]));
    const categoryNames = new Map(data.categories.map((c) => [c.id, c.name]));

    const picked = data.transactions
      .filter((t) => t.date >= p.start && t.date <= p.end && !isSplitParent(t))
      .filter((t) => categoryId === null || t.category_id === categoryId)
      .filter((t) => {
        if (needle === undefined || needle === '') return true;
        const payee = (data.payees.get(t.payee_id) ?? '').toLowerCase();
        return payee.includes(needle) || (t.description ?? '').toLowerCase().includes(needle);
      })
      .filter((t) => p.min_cents === undefined || Math.abs(t.amount) >= p.min_cents)
      .filter((t) => p.max_cents === undefined || Math.abs(t.amount) <= p.max_cents)
      .sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : b.date.localeCompare(a.date)))
      .slice(0, p.limit);

    const rows = picked.map((t) => ({
      date: t.date,
      payee: data.payees.get(t.payee_id) ?? '',
      description: t.description ?? '',
      category: t.category_id ? (categoryNames.get(t.category_id) ?? '') : '',
      account: accountNames.get(t.account_id) ?? '',
      type: t.type,
      amount: money(t.amount, data.currency)
    }));
    const extra: Record<string, unknown> = { range: { start: p.start, end: p.end } };
    if (categoryId === '') extra.category_found = false;
    return capped(rows, extra);
  }
};

const budgetStatus: ToolSpec = {
  name: 'budget_status',
  description:
    'For one month: budgeted, spent and left for each category, or for one category. Also the total budgeted and left to budget.',
  schema: SCHEMAS.budget_status,
  run: (input, ctx) => {
    const { month, category_name } = input as z.infer<typeof SCHEMAS.budget_status>;
    const data = loadData(ctx.db);
    const planned = plannedFor(data, month);
    let cats = liveCategories(data);
    if (category_name !== undefined) {
      const one = findCategory(data, category_name);
      if (!one) return { month, found: false, message: 'No category has that name.' };
      cats = [one];
    }
    const rows = cats.map((c) => {
      const carried = carriedBalance(c, data.transactions, data.monthBudgets, month, (m) =>
        plannedFor(data, m)
      );
      return {
        name: c.name,
        group: groupName(data, c.group_id),
        budgeted: money(categoryBudget(c, month, data.monthBudgets, planned), data.currency),
        spent: money(categorySpent(data.transactions, c.id, month), data.currency),
        carried: money(carried, data.currency),
        left: money(
          categoryAvailable(c, data.transactions, data.monthBudgets, month, planned, carried),
          data.currency
        )
      };
    });
    const extra: Record<string, unknown> = {
      month,
      found: true,
      range: monthRange(month),
      planned_income: money(planned, data.currency)
    };
    if (category_name === undefined) {
      const total = totalBudgeted(cats, month, data.monthBudgets, planned);
      extra.total_budgeted = money(total, data.currency);
      extra.left_to_budget = money(budgetProgress(total, planned).left, data.currency);
    }
    return capped(rows, extra);
  }
};

const goalsProgress: ToolSpec = {
  name: 'goals_progress',
  description:
    'Each goal: target, saved, percent done, and months left at the monthly contribution.',
  schema: SCHEMAS.goals_progress,
  run: (_input, ctx) => {
    const data = loadData(ctx.db);
    const today = ctx.today;
    const month = today.slice(0, 7);
    // Debt months use the same payoff function and defaults as the Goals page
    // (highest APR first, no extra payment; the page's extra-payment box is not saved).
    const debts = data.goals.filter((g) => g.type === 'debt_payoff');
    const debtPlan = calculateDebtPayoffPlan(debts, 0, 'avalanche');
    const debtCompletion = addMonths(month, debtPlan.monthsToFreedom);
    const rows = data.goals.map((g) => {
      const progress = calculateSavingsProgress(g, dayAsDate(ctx.today));
      if (g.type === 'debt_payoff') {
        return {
          name: g.name,
          kind: 'debt',
          target: money(g.target_amount, data.currency),
          saved: money(g.saved_so_far, data.currency),
          percent_done: Math.round(progress.percent),
          monthly_contribution: money(g.monthly_contribution, data.currency),
          months_left: debtPlan.monthsToFreedom,
          completion_month: debtCompletion
        };
      }
      const estimate = goalEstimate(g, month);
      return {
        name: g.name,
        kind: 'savings',
        target: money(g.target_amount, data.currency),
        saved: money(g.saved_so_far, data.currency),
        percent_done: Math.round(progress.percent),
        monthly_contribution: money(g.monthly_contribution, data.currency),
        months_left: Number.isFinite(estimate.months) ? estimate.months : null,
        completion_month: estimate.completionMonth
      };
    });
    const debtPayoff =
      debts.length === 0
        ? undefined
        : {
            note: 'All debts together, highest APR first, no extra payment. Same numbers as the Goals page.',
            debt_free_in_months: debtPlan.monthsToFreedom,
            estimated_interest: money(debtPlan.totalInterest, data.currency)
          };
    return capped(rows, { as_of: today, ...(debtPayoff ? { debt_payoff: debtPayoff } : {}) });
  }
};

const netWorth: ToolSpec = {
  name: 'net_worth',
  description:
    'Assets, debts and net worth today. Past months are not kept, so months_back above 0 gives no numbers.',
  schema: SCHEMAS.net_worth,
  run: (input, ctx) => {
    const { months_back } = input as z.infer<typeof SCHEMAS.net_worth>;
    const data = loadData(ctx.db);
    const today = ctx.today;
    if (months_back > 0) {
      return {
        as_of: today,
        available: false,
        message: 'Past net worth is not kept, so no earlier numbers are known.'
      };
    }
    const snap = snapshot(data.accounts, today);
    return capped(
      snap.by_account.map((a) => ({
        name: a.name,
        type: a.type,
        balance: money(a.balance, data.currency)
      })),
      {
        as_of: today,
        available: true,
        assets: money(snap.assets, data.currency),
        liabilities: money(snap.liabilities, data.currency),
        net_worth: money(snap.net_worth, data.currency)
      }
    );
  }
};

const canIAfford: ToolSpec = {
  name: 'can_i_afford',
  description:
    'Checks a purchase amount against one category left (if named) and against the total remaining this month. Gives facts only.',
  schema: SCHEMAS.can_i_afford,
  run: (input, ctx) => {
    const { amount_cents, category_name } = input as z.infer<typeof SCHEMAS.can_i_afford>;
    const data = loadData(ctx.db);
    const month = ctx.today.slice(0, 7);
    const planned = plannedFor(data, month);
    const cats = liveCategories(data);
    const total = totalBudgeted(cats, month, data.monthBudgets, planned);
    const rem = remaining(
      planned,
      spentInMonth(data.transactions, month),
      setAside(data.categories, data.transactions, data.monthBudgets, month, planned)
    );
    const out: Record<string, unknown> = {
      month,
      amount: money(amount_cents, data.currency),
      remaining: money(rem, data.currency),
      enough_remaining: amount_cents <= rem,
      left_to_budget: money(budgetProgress(total, planned).left, data.currency)
    };
    if (category_name !== undefined) {
      const c = findCategory(data, category_name);
      if (!c) {
        out.category = { found: false };
      } else {
        const carried = carriedBalance(c, data.transactions, data.monthBudgets, month, (m) =>
          plannedFor(data, m)
        );
        const left = categoryAvailable(
          c,
          data.transactions,
          data.monthBudgets,
          month,
          planned,
          carried
        );
        out.category = {
          found: true,
          name: c.name,
          left: money(left, data.currency),
          enough: amount_cents <= left
        };
      }
    }
    return out;
  }
};

const explainRemaining: ToolSpec = {
  name: 'explain_remaining',
  description:
    'The parts of Remaining for one month (planned income, received, spent, set aside), or the parts of one category left.',
  schema: SCHEMAS.explain_remaining,
  run: (input, ctx) => {
    const { month, category_name } = input as z.infer<typeof SCHEMAS.explain_remaining>;
    const data = loadData(ctx.db);
    const planned = plannedFor(data, month);
    if (category_name !== undefined) {
      const c = findCategory(data, category_name);
      if (!c) return { month, found: false, message: 'No category has that name.' };
      const budget = categoryBudget(c, month, data.monthBudgets, planned);
      const spent = categorySpent(data.transactions, c.id, month);
      const carried = carriedBalance(c, data.transactions, data.monthBudgets, month, (m) =>
        plannedFor(data, m)
      );
      const state = overBudget(budget, spent);
      return {
        month,
        found: true,
        name: c.name,
        budgeted: money(budget, data.currency),
        spent: money(spent, data.currency),
        carried: money(carried, data.currency),
        left: money(
          categoryAvailable(c, data.transactions, data.monthBudgets, month, planned, carried),
          data.currency
        ),
        over_by: state.over ? money(state.amount, data.currency) : null,
        rolls_over: c.rollover_mode === 'rolls_over'
      };
    }
    const spent = spentInMonth(data.transactions, month);
    const aside = setAside(data.categories, data.transactions, data.monthBudgets, month, planned);
    const spots = budgetTroubleSpots(
      data.categories,
      data.transactions,
      data.monthBudgets,
      month,
      planned
    );
    return {
      month,
      formula: 'Remaining = planned income minus spent minus set aside.',
      planned_income: money(planned, data.currency),
      received: money(receivedIncome(data.transactions, month), data.currency),
      spent: money(spent, data.currency),
      set_aside: money(aside, data.currency),
      remaining: money(remaining(planned, spent, aside), data.currency),
      over_budget_categories: spots.slice(0, 5).map((s) => ({
        name: s.category.name,
        over_by: money(s.overAmount, data.currency)
      }))
    };
  }
};

/** Every read-only tool, in plan 9 order. A test checks the names (no write verbs). */
export const TOOLS: readonly ToolSpec[] = [
  getSummary,
  spendingByCategory,
  listTransactions,
  budgetStatus,
  goalsProgress,
  netWorth,
  canIAfford,
  explainRemaining
];

/** The JSON Schema the provider gets, derived from the zod schema (no second copy to drift). */
export function toolInputSchema(tool: ToolSpec): Record<string, unknown> {
  const json = z.toJSONSchema(tool.schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

/** Runs one tool call from the model. Bad input or an unknown name becomes a plain error for the model. */
export function runTool(name: string, rawInput: unknown, ctx: ToolContext): ToolOutcome {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, error: 'There is no tool with that name.' };
  const parsed = tool.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.') || 'input').slice(0, 5);
    return {
      ok: false,
      error: `The input for ${tool.name} is not valid. Check these fields: ${[...new Set(fields)].join(', ')}.`
    };
  }
  try {
    return { ok: true, result: tool.run(parsed.data, ctx) };
  } catch (err) {
    if (err instanceof ToolInputError) return { ok: false, error: err.message };
    // Log the error name only. Never the input or the data.
    console.error('Chat tool failed:', err instanceof Error ? err.name : 'unknown');
    return { ok: false, error: 'The tool could not finish. Try a smaller question.' };
  }
}
