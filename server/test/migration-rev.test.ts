import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ENTITY_NAMES } from '../db/entities.ts';
import { MIGRATIONS, currentVersion, migrate } from '../db/migrations.ts';
import { openDatabase } from '../db/open.ts';

describe('migration 2 on a database that already has migration 1 and rows', () => {
  let dir: string | null = null;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('backfills distinct revs in updated_at, entity, id order and sets the counter to the max', () => {
    dir = mkdtempSync(join(tmpdir(), 'ynbb-mig-'));
    const db = openDatabase(join(dir, 'budget.db'));
    try {
      // Build the version 1 database exactly as an existing install has it.
      const m1 = MIGRATIONS.find((m) => m.version === 1);
      if (!m1) throw new Error('migration 1 missing');
      db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
      db.exec('BEGIN IMMEDIATE');
      db.exec(m1.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(1, '2026-01-01T00:00:00.000Z');
      db.exec('COMMIT');

      // Synthetic rows. goals and tags share an updated_at, so the entity name breaks the tie.
      const insert = (table: string, id: string, updatedAt: string) =>
        db
          .prepare(`INSERT INTO ${table} (id, data, updated_at, deleted_at) VALUES (?, ?, ?, NULL)`)
          .run(id, JSON.stringify({ id, updated_at: updatedAt }), updatedAt);
      insert('accounts', 'a1', '2026-01-03T00:00:00.000Z');
      insert('tags', 't1', '2026-01-01T00:00:00.000Z');
      insert('tags', 't2', '2026-01-02T00:00:00.000Z');
      insert('goals', 'g1', '2026-01-01T00:00:00.000Z');

      expect(currentVersion(db)).toBe(1);
      expect(migrate(db)).toBe(2);

      const revs = ENTITY_NAMES.flatMap((table) =>
        (db.prepare(`SELECT id, rev FROM ${table}`).all() as Array<{ id: string; rev: number }>).map((row) => ({
          table,
          id: row.id,
          rev: Number(row.rev),
        })),
      );
      expect(revs).toHaveLength(4);
      expect(new Set(revs.map((r) => r.rev)).size).toBe(4);

      const byId = Object.fromEntries(revs.map((r) => [r.id, r.rev]));
      expect(byId).toEqual({ g1: 1, t1: 2, t2: 3, a1: 4 });

      const counter = db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get();
      expect(Number(counter?.value)).toBe(4);
    } finally {
      db.close();
    }
  });

  it('a fresh database gets counter 0 after both migrations', () => {
    dir = mkdtempSync(join(tmpdir(), 'ynbb-mig-'));
    const db = openDatabase(join(dir, 'budget.db'));
    try {
      migrate(db);
      const counter = db.prepare("SELECT value FROM sync_meta WHERE key = 'rev'").get();
      expect(Number(counter?.value)).toBe(0);
    } finally {
      db.close();
    }
  });
});
