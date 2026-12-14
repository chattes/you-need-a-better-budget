import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

// Vitest 2 (Vite 6) cannot resolve the node:sqlite builtin for import, so load it through
// Node's own require. Same module, same API. Only the type is imported statically.
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

/** Opens (and creates, if needed) the SQLite file with the pragmas from plan section 4. */
export function openDatabase(file: string): DatabaseSyncType {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  return db;
}
