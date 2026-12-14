import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered, never edited after release. Migration 1 holds the phase a schema:
 * the 12 entity tables with indexes (plan 4.2) and the settings table (plan 4.3).
 * Later phases add their own migrations for llm_config (3), import_* (4), and chat_* and summary_cache.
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
  {
    version: 2,
    name: 'sync revision counter: rev column, sync_meta, backfill',
    sql: `
CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO sync_meta (key, value) VALUES ('rev', 0);
ALTER TABLE accounts ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX accounts_rev ON accounts(rev);
ALTER TABLE categories ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX categories_rev ON categories(rev);
ALTER TABLE groups ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX groups_rev ON groups(rev);
ALTER TABLE transactions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX transactions_rev ON transactions(rev);
ALTER TABLE month_budgets ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX month_budgets_rev ON month_budgets(rev);
ALTER TABLE income_plan ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX income_plan_rev ON income_plan(rev);
ALTER TABLE goals ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX goals_rev ON goals(rev);
ALTER TABLE subscriptions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX subscriptions_rev ON subscriptions(rev);
ALTER TABLE scheduled ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX scheduled_rev ON scheduled(rev);
ALTER TABLE rules ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX rules_rev ON rules(rev);
ALTER TABLE tags ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX tags_rev ON tags(rev);
ALTER TABLE payees ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
CREATE INDEX payees_rev ON payees(rev);

-- Backfill: give every existing row a unique rev, in updated_at, entity, id order (1..N).
CREATE TEMP TABLE rev_backfill AS
SELECT entity, id, ROW_NUMBER() OVER (ORDER BY updated_at, entity, id) AS rev FROM (
  SELECT 'accounts' AS entity, id, updated_at FROM accounts UNION ALL
  SELECT 'categories', id, updated_at FROM categories UNION ALL
  SELECT 'groups', id, updated_at FROM groups UNION ALL
  SELECT 'transactions', id, updated_at FROM transactions UNION ALL
  SELECT 'month_budgets', id, updated_at FROM month_budgets UNION ALL
  SELECT 'income_plan', id, updated_at FROM income_plan UNION ALL
  SELECT 'goals', id, updated_at FROM goals UNION ALL
  SELECT 'subscriptions', id, updated_at FROM subscriptions UNION ALL
  SELECT 'scheduled', id, updated_at FROM scheduled UNION ALL
  SELECT 'rules', id, updated_at FROM rules UNION ALL
  SELECT 'tags', id, updated_at FROM tags UNION ALL
  SELECT 'payees', id, updated_at FROM payees
);
UPDATE accounts SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'accounts' AND b.id = accounts.id);
UPDATE categories SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'categories' AND b.id = categories.id);
UPDATE groups SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'groups' AND b.id = groups.id);
UPDATE transactions SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'transactions' AND b.id = transactions.id);
UPDATE month_budgets SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'month_budgets' AND b.id = month_budgets.id);
UPDATE income_plan SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'income_plan' AND b.id = income_plan.id);
UPDATE goals SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'goals' AND b.id = goals.id);
UPDATE subscriptions SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'subscriptions' AND b.id = subscriptions.id);
UPDATE scheduled SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'scheduled' AND b.id = scheduled.id);
UPDATE rules SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'rules' AND b.id = rules.id);
UPDATE tags SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'tags' AND b.id = tags.id);
UPDATE payees SET rev = (SELECT b.rev FROM rev_backfill b WHERE b.entity = 'payees' AND b.id = payees.id);
UPDATE sync_meta SET value = (SELECT COALESCE(MAX(rev), 0) FROM rev_backfill) WHERE key = 'rev';
DROP TABLE rev_backfill;
`,
  },
  {
    version: 3,
    name: 'phase b: llm_config (AI provider settings and encrypted key)',
    sql: `
CREATE TABLE llm_config (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  provider       TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai_compatible')),
  base_url       TEXT NOT NULL,
  model          TEXT NOT NULL,
  key_last4      TEXT NOT NULL,
  key_iv         BLOB NOT NULL,
  key_tag        BLOB NOT NULL,
  key_ciphertext BLOB NOT NULL,
  updated_at     TEXT NOT NULL
);
`,
  },
  {
    version: 4,
    name: 'phase c: import staging (import_batches, import_rows)',
    sql: `
CREATE TABLE import_batches (
  id                 TEXT PRIMARY KEY,
  status             TEXT NOT NULL CHECK (status IN ('uploaded', 'parsed', 'categorizing', 'ready', 'committed', 'cancelled')),
  default_account_id TEXT NULL,
  file_count         INTEGER NOT NULL,
  row_count          INTEGER NOT NULL DEFAULT 0,
  ai_input_tokens    INTEGER NOT NULL DEFAULT 0,
  ai_output_tokens   INTEGER NOT NULL DEFAULT 0,
  files_json         TEXT NOT NULL DEFAULT '[]',
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE import_rows (
  id              TEXT PRIMARY KEY,
  batch_id        TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  source_file     TEXT NOT NULL,
  row_no          INTEGER NOT NULL,
  date            TEXT NOT NULL,            -- YYYY-MM-DD
  amount_cents    INTEGER NOT NULL,         -- signed, expense negative
  description_raw TEXT NOT NULL,
  payee_clean     TEXT NOT NULL,
  fitid           TEXT NULL,                -- OFX FITID when present
  dedupe_key      TEXT NOT NULL,
  is_duplicate    INTEGER NOT NULL DEFAULT 0 CHECK (is_duplicate IN (0, 1)),
  decided_by      TEXT NOT NULL DEFAULT 'none' CHECK (decided_by IN ('none', 'rule', 'ai', 'user')),
  proposal_json   TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'skipped')),
  account_id      TEXT NULL                 -- resolved account, null = not known yet
);
CREATE INDEX import_rows_batch ON import_rows(batch_id, row_no);
CREATE INDEX import_rows_dedupe ON import_rows(dedupe_key);
`,
  },
  {
    version: 5,
    name: 'phase d: chat threads and messages',
    sql: `
CREATE TABLE chat_threads (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NULL
);

CREATE TABLE chat_messages (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content    TEXT NOT NULL,
  tool_json  TEXT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX chat_messages_thread ON chat_messages(thread_id, created_at);
`,
  },
  {
    version: 6,
    name: 'phase e: dashboard summary cache',
    sql: `
CREATE TABLE summary_cache (
  cache_key  TEXT PRIMARY KEY,
  data_hash  TEXT NOT NULL,
  model      TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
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
