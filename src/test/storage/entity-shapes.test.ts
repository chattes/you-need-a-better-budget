// @vitest-environment node
// Every synced entity type, built the way the browser stores build them, must pass the server's
// push checks. Rows come from the sample-data generator (same shapes as the stores write), with the
// sample's readable 'demo-' ids swapped for UUIDs, because the server only accepts UUID ids.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, type TestDb } from '../../../server/test/helpers.ts';
import { ENTITY_NAMES } from '../../../server/db/entities.ts';
import { buildSampleData } from '$lib/sample/sample-data';
import { HttpSyncClient } from '$lib/storage/http-sync';
import type { Change } from '$lib/storage/repository';

const DEVICE = 'browser-1';
const STAMP = '2026-03-09T10:00:00.000Z';
const DIST = '/nonexistent-dist-for-api-tests';

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
});
afterEach(() => t.close());

/** Replaces every 'demo-…' string value with a stable UUID, so references between rows still match. */
function withUuids(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const map = new Map<string, string>();
  const swap = (v: unknown): unknown => {
    if (typeof v === 'string' && v.startsWith('demo-')) {
      if (!map.has(v)) map.set(v, crypto.randomUUID());
      return map.get(v);
    }
    if (Array.isArray(v)) return v.map(swap);
    return v;
  };
  return rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, swap(v)])));
}

/** One change per row, for every entity type. Sample rows first, then the two categories from the Add category dialog. */
function browserRowsByEntity(): Record<string, Array<Record<string, unknown>>> {
  const s = buildSampleData('2026-03-15');
  const base = { created_at: STAMP, updated_at: STAMP, device_id: DEVICE, deleted_at: null };
  const dialogCategory = (id: string, name: string, monthlyTarget: number, sortOrder: number) => ({
    ...base,
    id,
    group_id: null,
    name,
    icon: 'circle',
    color: '#64748b',
    monthly_target: monthlyTarget,
    target_percent: null,
    cadence: 'monthly',
    due_day: null,
    rollover_mode: 'starts_fresh',
    duration: 'ongoing',
    duration_month: null,
    note: '',
    goal_id: null,
    is_archived: false,
    sort_order: sortOrder
  });
  const fuelId = '00000000-0000-4000-8000-0000000000f1';
  const monthBudget = { ...base, id: '00000000-0000-4000-8000-0000000000b1', month: '2026-03', category_id: fuelId, budgeted: 18000 };
  const payee = { ...base, id: '00000000-0000-4000-8000-0000000000a1', name: 'Shell', default_category_id: fuelId, renaming_rule: null };
  return {
    accounts: withUuids(s.accounts as unknown as Array<Record<string, unknown>>),
    groups: withUuids(s.groups as unknown as Array<Record<string, unknown>>),
    categories: withUuids([
      ...(s.categories as unknown as Array<Record<string, unknown>>),
      dialogCategory(fuelId, 'Fuel', 18000, 90),
      dialogCategory('00000000-0000-4000-8000-0000000000f2', 'Subscriptions', 6000, 91)
    ]),
    transactions: withUuids(s.transactions as unknown as Array<Record<string, unknown>>),
    month_budgets: [monthBudget],
    income_plan: withUuids(s.income_plan as unknown as Array<Record<string, unknown>>),
    goals: withUuids(s.goals as unknown as Array<Record<string, unknown>>),
    subscriptions: withUuids(s.subscriptions as unknown as Array<Record<string, unknown>>),
    scheduled: withUuids(s.scheduled as unknown as Array<Record<string, unknown>>),
    rules: withUuids(s.rules as unknown as Array<Record<string, unknown>>),
    tags: withUuids(s.tags as unknown as Array<Record<string, unknown>>),
    payees: [payee]
  };
}

describe('every synced entity type passes the server push', () => {
  it('pushes one browser-shaped row of each of the 12 types, and the server applies all of them', async () => {
    const rows = browserRowsByEntity();
    expect(Object.keys(rows).sort()).toEqual([...ENTITY_NAMES].sort());

    const changes: Change[] = Object.entries(rows).flatMap(([entity, list]) =>
      list.map((row) => ({
        entity,
        id: String(row.id),
        operation: 'upsert' as const,
        data: row,
        updated_at: String(row.updated_at)
      }))
    );

    const app = makeApp(db, DIST);
    const client = new HttpSyncClient((url, init) => app.request(url, init));
    const page = await client.push(DEVICE, changes);

    const refused = page.results.filter((r) => r.status !== 'applied');
    expect(refused).toEqual([]);
    expect(page.results).toHaveLength(changes.length);
  });

  it('the two categories from the Add category dialog reach the server as applied', async () => {
    const rows = browserRowsByEntity();
    const dialog = rows.categories!.filter((c) => c.name === 'Fuel' || c.name === 'Subscriptions');
    const app = makeApp(db, DIST);
    const client = new HttpSyncClient((url, init) => app.request(url, init));
    const page = await client.push(
      DEVICE,
      dialog.map((row) => ({ entity: 'categories', id: String(row.id), operation: 'upsert' as const, data: row, updated_at: STAMP }))
    );
    expect(page.results.map((r) => r.status)).toEqual(['applied', 'applied']);
  });
});
