// Helpers for the dashboard summary tests. Synthetic numbers and names only. No network: the AI is a fake provider.
import type { DatabaseSync } from 'node:sqlite';
import { upsertRow } from '../db/entities.ts';
import { putLlmConfig } from '../llm/config.ts';
import type { ChatProvider, ChatRequest, ProviderEvent } from '../llm/providers.ts';
import { TEST_KEK } from './helpers.ts';
import { seed, seedAccount, seedGroup } from './import-helpers.ts';

/** Fixed clock: 13 December 2026 at noon, local time. */
export const SUMMARY_NOW = new Date(2026, 11, 13, 12, 0, 0);
export const SUMMARY_TODAY = '2026-12-13';
/** Fake key. Not a real secret. The tests check it never shows up in an answer. */
export const SUMMARY_KEY_TEXT = 'fake-key-0000-summary-test';
const STAMP = '2026-01-01T00:00:00.000Z';

/** A small household for December 2026, in synthetic numbers. */
export function seedSummaryHousehold(db: DatabaseSync): void {
  seedAccount(db, 'acc-chq', 'Chequing', 500_000);
  seed(db, 'accounts', 'acc-card', {
    name: 'Visa',
    type: 'credit_card',
    balance: -20_000,
    currency: 'CAD',
    is_budget_account: false,
    is_closed: false,
    sort_order: 1,
    liability_kind: 'credit_card',
    created_at: STAMP,
    device_id: 'test'
  });
  seedGroup(db, 'grp-food', 'Food');
  seedGroup(db, 'grp-home', 'Home');
  seedCat(db, 'cat-groc', 'Groceries', 'grp-food', 60_000);
  seedCat(db, 'cat-dine', 'Dining', 'grp-food', 20_000);
  seedCat(db, 'cat-rent', 'Rent', 'grp-home', 150_000);
  seed(db, 'income_plan', 'plan-1', {
    month: '2026-01',
    mode: 'fixed',
    pay_amount: 300_000,
    frequency: 'once_monthly',
    pay_day: 1,
    note: '',
    created_at: STAMP,
    device_id: 'test'
  });
  seed(db, 'goals', 'goal-trip', {
    name: 'Trip fund',
    type: 'savings',
    target_amount: 100_000,
    target_date: null,
    saved_so_far: 40_000,
    monthly_contribution: 10_000,
    description: '',
    linked_account_id: null,
    linked_category_id: null,
    debt_apr: 0,
    debt_min_payment: 0,
    payoff_strategy: 'avalanche',
    created_at: STAMP,
    device_id: 'test'
  });
  payee(db, 'pay-groc', 'Fresh Market');
  payee(db, 'pay-dine', 'Corner Cafe');
  payee(db, 'pay-landlord', 'Landlord');
  payee(db, 'pay-employer', 'Acme Payroll');
}

function seedCat(db: DatabaseSync, id: string, name: string, groupId: string, target: number): void {
  seed(db, 'categories', id, {
    group_id: groupId,
    name,
    icon: 'Tag',
    color: '#000',
    monthly_target: target,
    target_percent: null,
    cadence: 'monthly',
    due_day: null,
    rollover_mode: 'starts_fresh',
    duration: 'ongoing',
    duration_month: null,
    note: '',
    goal_id: null,
    is_archived: false,
    sort_order: 0,
    created_at: STAMP,
    device_id: 'test'
  });
}

function payee(db: DatabaseSync, id: string, name: string): void {
  seed(db, 'payees', id, {
    name,
    default_category_id: null,
    renaming_rule: null,
    created_at: STAMP,
    device_id: 'test'
  });
}

export interface SeedSummaryTxn {
  date: string;
  amount: number;
  payee?: string;
  category?: string | null;
  type?: 'expense' | 'income';
  description?: string;
  /** Later stamp for a changed row. The sync upsert only takes a newer updated_at. */
  stamp?: string;
}

/** Writes one transaction through the same upsert path as sync. */
export function seedSummaryTxn(db: DatabaseSync, id: string, t: SeedSummaryTxn): void {
  const stamp = t.stamp ?? STAMP;
  upsertRow(db, 'transactions', {
    id,
    updated_at: stamp,
    deleted_at: null,
    data: JSON.stringify({
      date: t.date,
      amount: t.amount,
      payee_id: t.payee ?? 'pay-none',
      category_id: t.category ?? null,
      account_id: 'acc-chq',
      goal_id: null,
      type: t.type ?? (t.amount < 0 ? 'expense' : 'income'),
      description: t.description ?? '',
      notes: '',
      tags: [],
      is_split: false,
      split_parent_id: null,
      transfer_pair_id: null,
      excluded_from_budget: false,
      repeat_rule_id: null,
      import_id: 'test',
      created_at: STAMP,
      device_id: 'test',
      id,
      updated_at: stamp,
      deleted_at: null
    })
  });
}

/** The standard December: income $3,000.00; groceries $85.00; dining $252.00 (over by $52.00); rent $1,500.00. */
export function seedSummaryMonth(db: DatabaseSync): void {
  seedSummaryTxn(db, 'tx-pay', { date: '2026-12-06', amount: 300_000, payee: 'pay-employer', type: 'income' });
  seedSummaryTxn(db, 'tx-groc', {
    date: '2026-12-07',
    amount: -8_500,
    payee: 'pay-groc',
    category: 'cat-groc',
    description: 'weekly shop'
  });
  seedSummaryTxn(db, 'tx-dine', {
    date: '2026-12-08',
    amount: -25_200,
    payee: 'pay-dine',
    category: 'cat-dine',
    description: 'dinner out'
  });
  seedSummaryTxn(db, 'tx-rent', { date: '2026-12-01', amount: -150_000, payee: 'pay-landlord', category: 'cat-rent' });
}

/** Saves a usable fake AI key (openai_compatible, loopback base URL). Nothing is sent to it: tests inject the provider. */
export function saveFakeAiKey(db: DatabaseSync, now: Date = SUMMARY_NOW): void {
  putLlmConfig(
    db,
    TEST_KEK,
    {
      provider: 'openai_compatible',
      base_url: 'http://127.0.0.1:9911/v1',
      model: 'fake-model',
      api_key: SUMMARY_KEY_TEXT
    },
    now
  );
}

/**
 * A provider that records every call. `events` gives the events for each call in order (the last list repeats).
 * A function may be given instead of events, to throw or to stop.
 */
export interface RecordingProvider {
  provider: ChatProvider;
  calls: ChatRequest[];
}

export function recordingProvider(events: ProviderEvent[] | ProviderEvent[][] | (() => AsyncGenerator<ProviderEvent>)): RecordingProvider {
  const calls: ChatRequest[] = [];
  let n = 0;
  const provider: ChatProvider = {
    name: 'mock',
    chat(req: ChatRequest): AsyncIterable<ProviderEvent> {
      calls.push(req);
      if (typeof events === 'function') return events();
      const script: ProviderEvent[] = Array.isArray(events[0])
        ? ((events as ProviderEvent[][])[Math.min(n, (events as ProviderEvent[][]).length - 1)] ?? [])
        : (events as ProviderEvent[]);
      n++;
      return (async function* () {
        for (const e of script) yield e;
      })();
    }
  };
  return { provider, calls };
}

/**
 * Text deltas and a usage event, as a provider would send them. `stopReason` is the end marker on done:
 * 'end_turn' is a normal end (the default); null sends no marker at all (a cut-off stream).
 */
export function answerEvents(text: string, stopReason: string | null = 'end_turn'): ProviderEvent[] {
  const pieces = text.match(/.{1,16}/gs) ?? [];
  return [
    ...pieces.map((t): ProviderEvent => ({ type: 'text_delta', text: t })),
    { type: 'done', inputTokens: 120, outputTokens: 40, estimated: false, ...(stopReason ? { stopReason } : {}) }
  ];
}
