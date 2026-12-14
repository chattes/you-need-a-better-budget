import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENTITY_NAMES } from '../db/entities.ts';
import { currentVersion, migrate } from '../db/migrations.ts';
import { makeTestDb, type TestDb } from './helpers.ts';

describe('schema after migrate', () => {
  let t: TestDb;

  beforeEach(() => {
    t = makeTestDb();
  });

  afterEach(() => {
    t.close();
  });

  it('has the 12 entity tables', () => {
    const tables = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));
    for (const entity of ENTITY_NAMES) {
      expect(tables).toContain(entity);
    }
    expect(ENTITY_NAMES).toHaveLength(12);
  });

  it('has one _updated index per entity table (12 indexes)', () => {
    const indexes = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_updated'")
      .all()
      .map((row) => String(row.name));
    expect(indexes).toHaveLength(12);
    for (const entity of ENTITY_NAMES) {
      expect(indexes).toContain(`${entity}_updated`);
    }
  });

  it('has the settings table and the migration table', () => {
    const tables = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));
    expect(tables).toContain('settings');
    expect(tables).toContain('schema_migrations');
  });

  it('has llm_config (migration 3), import tables (migration 4) and chat tables (migration 5) and summary_cache (migration 6)', () => {
    const tables = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));
    expect(tables).toContain('llm_config');
    expect(tables).toContain('import_batches');
    expect(tables).toContain('import_rows');
    expect(tables).toContain('chat_threads');
    expect(tables).toContain('chat_messages');
    expect(tables).toContain('summary_cache');
  });

  it('records version 6 and is safe to run twice', () => {
    expect(currentVersion(t.db)).toBe(6);
    expect(migrate(t.db)).toBe(6);
    const count = t.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get();
    expect(Number(count?.n)).toBe(6);
  });

  it('each entity table has exact columns: id (pk), data, updated_at, deleted_at (nullable), rev (migration 2)', () => {
    for (const entity of ENTITY_NAMES) {
      const cols = t.db.prepare(`PRAGMA table_info(${entity})`).all() as Array<{
        name: string;
        notnull: number;
        pk: number;
        type: string;
      }>;
      expect(cols).toHaveLength(5);
      const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
      expect(byName.id).toMatchObject({ pk: 1, type: 'TEXT' });
      expect(byName.data).toMatchObject({ notnull: 1, pk: 0, type: 'TEXT' });
      expect(byName.updated_at).toMatchObject({ notnull: 1, pk: 0, type: 'TEXT' });
      expect(byName.deleted_at).toMatchObject({ notnull: 0, pk: 0, type: 'TEXT' });
      expect(byName.rev).toMatchObject({ notnull: 1, pk: 0, type: 'INTEGER' });
    }
  });

  it('has one _rev index per entity table and the sync_meta counter at 0 on a new database', () => {
    const indexes = t.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_rev'")
      .all()
      .map((row) => String(row.name));
    expect(indexes).toHaveLength(12);
    for (const entity of ENTITY_NAMES) {
      expect(indexes).toContain(`${entity}_rev`);
    }
    const meta = t.db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get();
    expect(Number(meta?.value)).toBe(0);
  });
});
