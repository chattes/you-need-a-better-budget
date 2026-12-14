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
/** Host header every test request sends unless the test sets its own. Loopback, so the guard allows it. */
export const TEST_HOST = '127.0.0.1:8787';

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

/** The app, with a default loopback Host header on every request. A test can pass its own Host. */
export interface TestApp {
  request: (path: string, init?: RequestInit) => Promise<Response>;
}

export function makeApp(db: DatabaseSync, distDir: string, authRequired = false, extra: Partial<AppDeps> = {}): TestApp {
  const app = createApp({ db, distDir, authRequired, kek: TEST_KEK, ...extra });
  return {
    request: (path, init = {}) => Promise.resolve(app.request(path, withTransportHeaders(init))),
  };
}

/**
 * Adds what a real HTTP client sends: a Host header (unless the test sets one) and Content-Length for a string body.
 * The guard reads Content-Length to tell whether a request has a body, and app.request() does not add it.
 */
export function withTransportHeaders(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', TEST_HOST);
  if (typeof init.body === 'string' && !headers.has('content-length')) {
    headers.set('content-length', String(Buffer.byteLength(init.body)));
  }
  return { ...init, headers };
}

export async function postJson(app: TestApp, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function putJson(app: TestApp, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
