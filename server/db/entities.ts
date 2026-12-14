import type { DatabaseSync } from 'node:sqlite';

/** The 12 synced entity tables. Only these names ever reach SQL text. */
export const ENTITY_NAMES = [
  'accounts',
  'categories',
  'groups',
  'transactions',
  'month_budgets',
  'income_plan',
  'goals',
  'subscriptions',
  'scheduled',
  'rules',
  'tags',
  'payees',
] as const;

export type EntityName = (typeof ENTITY_NAMES)[number];

export function isEntityName(value: unknown): value is EntityName {
  return typeof value === 'string' && (ENTITY_NAMES as readonly string[]).includes(value);
}

/** Fields that hold integer cents (plan section 1: money = integer cents). */
export const MONEY_FIELDS: Record<EntityName, readonly string[]> = {
  accounts: ['balance', 'min_payment'],
  categories: ['monthly_target'],
  groups: ['budget'],
  transactions: ['amount'],
  month_budgets: ['budgeted'],
  income_plan: ['pay_amount'],
  goals: ['target_amount', 'saved_so_far', 'monthly_contribution', 'debt_min_payment'],
  subscriptions: ['amount'],
  scheduled: ['amount'],
  rules: [],
  tags: [],
  payees: [],
};

export interface StoredRow {
  id: string;
  data: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface PullRow extends StoredRow {
  entity: EntityName;
  rev: number;
}

function assertEntity(entity: string): asserts entity is EntityName {
  if (!isEntityName(entity)) {
    throw new Error('Unknown entity table.');
  }
}

export function getStoredUpdatedAt(db: DatabaseSync, entity: EntityName, id: string): { updated_at: string } | undefined {
  assertEntity(entity);
  const row = db.prepare(`SELECT updated_at FROM ${entity} WHERE id = ?`).get(id);
  return row ? { updated_at: String(row.updated_at) } : undefined;
}

/** The server revision counter (sync_meta, key 'rev'). Every applied write takes the next value. */
export function currentRev(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get();
  return Number(row?.value ?? 0);
}

/**
 * Last-write-wins upsert. The WHERE clause is the atomic guard from plan section 6:
 * a row is replaced only when the incoming updated_at is strictly newer.
 * An applied write takes the next rev (plan 5.2). A skipped write changes nothing, rev included.
 * Must run inside a transaction: the rev read and the bump must not interleave with another write.
 * Returns true when a row was written.
 */
export function upsertRow(db: DatabaseSync, entity: EntityName, row: StoredRow): boolean {
  assertEntity(entity);
  const rev = currentRev(db) + 1;
  const result = db
    .prepare(
      `INSERT INTO ${entity} (id, data, updated_at, deleted_at, rev) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         data = excluded.data,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at,
         rev = excluded.rev
       WHERE excluded.updated_at > ${entity}.updated_at`,
    )
    .run(row.id, row.data, row.updated_at, row.deleted_at, rev);
  if (Number(result.changes) !== 1) return false;
  db.prepare("UPDATE sync_meta SET value = ? WHERE key = 'rev'").run(rev);
  return true;
}

/**
 * Rows from all 12 tables with rev greater than `afterRev`, in rev order (rev is unique across tables).
 * Fetches limit + 1 rows so the caller can tell if a next page exists.
 */
export function pullRows(
  db: DatabaseSync,
  options: { afterRev: number; limit: number },
): { rows: PullRow[]; hasMore: boolean } {
  // Each table contributes at most limit + 1 rows, so the merged sort stays small.
  const parts = ENTITY_NAMES.map(
    (entity) =>
      `SELECT * FROM (SELECT '${entity}' AS entity, id, data, updated_at, deleted_at, rev FROM ${entity}
        WHERE rev > ? ORDER BY rev LIMIT ?)`,
  );
  const sql = `SELECT entity, id, data, updated_at, deleted_at, rev FROM (${parts.join(' UNION ALL ')})
    ORDER BY rev LIMIT ?`;
  const params = [...ENTITY_NAMES.flatMap(() => [options.afterRev, options.limit + 1]), options.limit + 1];
  const rows = db.prepare(sql).all(...params) as unknown as PullRow[];
  return {
    rows: rows.slice(0, options.limit),
    hasMore: rows.length > options.limit,
  };
}
