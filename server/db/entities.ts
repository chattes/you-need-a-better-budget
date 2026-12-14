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
}

export interface PullCursor {
  updated_at: string;
  entity: string;
  id: string;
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

/**
 * Last-write-wins upsert. The WHERE clause is the atomic guard from plan section 6:
 * a row is replaced only when the incoming updated_at is strictly newer.
 * Returns true when a row was written.
 */
export function upsertRow(db: DatabaseSync, entity: EntityName, row: StoredRow): boolean {
  assertEntity(entity);
  const result = db
    .prepare(
      `INSERT INTO ${entity} (id, data, updated_at, deleted_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         data = excluded.data,
         updated_at = excluded.updated_at,
         deleted_at = excluded.deleted_at
       WHERE excluded.updated_at > ${entity}.updated_at`,
    )
    .run(row.id, row.data, row.updated_at, row.deleted_at);
  return Number(result.changes) === 1;
}

/**
 * Rows from all 12 tables with updated_at after `since`, in order
 * updated_at, entity, id. Fetches limit + 1 rows so the caller can tell if a next page exists.
 */
export function pullRows(
  db: DatabaseSync,
  options: { since: string; after: PullCursor | null; limit: number },
): { rows: PullRow[]; hasMore: boolean } {
  const parts = ENTITY_NAMES.map(
    (entity) => `SELECT '${entity}' AS entity, id, data, updated_at, deleted_at FROM ${entity} WHERE updated_at > ?`,
  );
  const start: PullCursor = options.after ?? { updated_at: options.since, entity: '', id: '' };
  const sql = `SELECT entity, id, data, updated_at, deleted_at FROM (${parts.join(' UNION ALL ')})
    WHERE (updated_at, entity, id) > (?, ?, ?)
    ORDER BY updated_at, entity, id
    LIMIT ?`;
  const params = [
    ...ENTITY_NAMES.map(() => options.since),
    start.updated_at,
    start.entity,
    start.id,
    options.limit + 1,
  ];
  const rows = db.prepare(sql).all(...params) as unknown as PullRow[];
  return {
    rows: rows.slice(0, options.limit),
    hasMore: rows.length > options.limit,
  };
}
