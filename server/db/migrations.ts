import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered, never edited after release. Migration 1 holds the phase a schema:
 * the 12 entity tables with indexes (plan 4.2) and the settings table (plan 4.3).
 * Later phases add their own migrations for llm_config, chat_*, import_* and summary_cache.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'phase a: entity tables and settings',
    sql: `
CREATE TABLE accounts (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX accounts_updated ON accounts(updated_at);
CREATE TABLE categories (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX categories_updated ON categories(updated_at);
CREATE TABLE groups (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX groups_updated ON groups(updated_at);
CREATE TABLE transactions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX transactions_updated ON transactions(updated_at);
CREATE TABLE month_budgets (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX month_budgets_updated ON month_budgets(updated_at);
CREATE TABLE income_plan (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX income_plan_updated ON income_plan(updated_at);
CREATE TABLE goals (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX goals_updated ON goals(updated_at);
CREATE TABLE subscriptions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX subscriptions_updated ON subscriptions(updated_at);
CREATE TABLE scheduled (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX scheduled_updated ON scheduled(updated_at);
CREATE TABLE rules (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX rules_updated ON rules(updated_at);
CREATE TABLE tags (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX tags_updated ON tags(updated_at);
CREATE TABLE payees (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX payees_updated ON payees(updated_at);
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
];

export function currentVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get();
  return Number(row?.version ?? 0);
}

/** Applies every migration newer than the stored version. Each runs in its own transaction. */
export function migrate(db: DatabaseSync): number {
  // schema_migrations is the bookkeeping table from plan 4.1; it must exist before any version check.
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
)`);

  const start = currentVersion(db);
  for (const migration of MIGRATIONS) {
    if (migration.version <= start) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        migration.version,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return currentVersion(db);
}
