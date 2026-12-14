import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createApp, type AppDeps } from '../app.ts';
import { migrate } from '../db/migrations.ts';
import { openDatabase } from '../db/open.ts';
import { kekFromAppSecret } from '../llm/crypto.ts';

/** Fake APP_SECRET for tests only. Not a real secret. */
export const TEST_APP_SECRET = 'test-app-secret-for-tests-only-0123';
export const TEST_KEK = kekFromAppSecret(TEST_APP_SECRET);

export interface TestDb {
  db: DatabaseSync;
  dir: string;
  close: () => void;
}

/** Temp SQLite file with migrations applied. Synthetic data only. */
export function makeTestDb(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'ynbb-test-'));
  const db = openDatabase(join(dir, 'budget.db'));
  migrate(db);
  return {
    db,
    dir,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function makeApp(db: DatabaseSync, distDir: string, authRequired = false, extra: Partial<AppDeps> = {}) {
  return createApp({ db, distDir, authRequired, kek: TEST_KEK, ...extra });
}

export async function postJson(app: ReturnType<typeof makeApp>, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function putJson(app: ReturnType<typeof makeApp>, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
