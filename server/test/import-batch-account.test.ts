// Import: the one account for a whole batch can be set again after the old account was deleted (restore path).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, type TestDb, type TestApp } from './helpers.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { fixtureBytes, seedAccount } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NO_SUCH = '99999999-9999-4999-8999-999999999999';

let t: TestDb;
let db: DatabaseSync;
let app: TestApp;

function file(name: string, bytes: Uint8Array): File {
  return new File([bytes as BlobPart], name, { type: 'text/csv' });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  return res.json();
}

function patchBatch(id: string, body: unknown): Promise<Response> {
  return app.request(`/api/import/batches/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function uploadWith(account: string): Promise<string> {
  const fd = new FormData();
  fd.append('files', file('bank.csv', fixtureBytes('bank-chequing.csv')));
  fd.append('default_account_id', account);
  const res = await app.request('/api/import/batches', { method: 'POST', body: fd });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Chequing 4321', 0);
  seedAccount(db, B, 'Visa 9999', 0);
  app = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS });
});

afterEach(() => t.close());

describe('PATCH /api/import/batches/:id (one account for the whole batch)', () => {
  it('sets the batch account and moves every row to it', async () => {
    const id = await uploadWith(A);
    const res = await patchBatch(id, { default_account_id: B });
    expect(res.status).toBe(200);
    expect((await json(res)).default_account_id).toBe(B);
    const info = await json(await app.request(`/api/import/batches/${id}`));
    expect(info.default_account_id).toBe(B);
    const rows = (await json(await app.request(`/api/import/batches/${id}/rows`))).rows as Array<{ account_id: string | null }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.account_id === B)).toBe(true);
  });

  it('refuses an account that does not exist', async () => {
    const id = await uploadWith(A);
    const res = await patchBatch(id, { default_account_id: NO_SUCH });
    expect(res.status).toBe(400);
  });

  it('refuses a deleted account', async () => {
    const id = await uploadWith(A);
    db.prepare('UPDATE accounts SET deleted_at = ? WHERE id = ?').run(NOW.toISOString(), B);
    const res = await patchBatch(id, { default_account_id: B });
    expect(res.status).toBe(400);
  });

  it('refuses a value that is not an id', async () => {
    const id = await uploadWith(A);
    expect((await patchBatch(id, { default_account_id: 'not-a-uuid' })).status).toBe(400);
    expect((await patchBatch(id, { default_account_id: null })).status).toBe(400);
  });

  it('refuses a batch that was cancelled', async () => {
    const id = await uploadWith(A);
    expect((await app.request(`/api/import/batches/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await patchBatch(id, { default_account_id: B })).status).toBe(409);
  });

  it('404 for an unknown batch', async () => {
    expect((await patchBatch(NO_SUCH, { default_account_id: B })).status).toBe(404);
  });
});
