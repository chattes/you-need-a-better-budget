// Import bugs found in the browser test (e0b): date warning, saved account on batch, remember rule, plain messages.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, TEST_KEK, type TestDb, type TestApp } from './helpers.ts';
import { putLlmConfig } from '../llm/config.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { parseCsvStatement } from '../import/parse-csv.ts';
import { fixtureBytes, mockAi, seedAccount, seedCategory, seedGroup, TEST_KEY } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const GROUP = '33333333-3333-4333-8333-333333333333';
const GROCERIES = '44444444-4444-4444-8444-444444444444';
const NO_SUCH_ACCOUNT = '99999999-9999-4999-8999-999999999999';

let t: TestDb;
let db: DatabaseSync;
let app: TestApp;

function file(name: string, bytes: Uint8Array | string): File {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return new File([data as BlobPart], name, { type: 'text/csv' });
}

async function upload(parts: File[], defaultAccount?: string): Promise<Response> {
  const fd = new FormData();
  for (const p of parts) fd.append('files', p);
  if (defaultAccount) fd.append('default_account_id', defaultAccount);
  return app.request('/api/import/batches', { method: 'POST', body: fd });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  return res.json();
}

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Chequing 4321', 0);
  seedGroup(db, GROUP, 'Food');
  seedCategory(db, GROCERIES, 'Groceries', GROUP);
  putLlmConfig(db, TEST_KEK, { provider: 'openai_compatible', base_url: 'http://127.0.0.1:9/v1', model: 'test-model', api_key: TEST_KEY }, NOW);
  const ai = mockAi({ categories: [{ id: GROCERIES, name: 'Groceries' }] });
  app = makeApp(db, t.dir, false, { llmProviderFactory: () => ai.provider, importCaps: DEFAULT_CAPS });
});

afterEach(() => t.close());

describe('bug 4: ISO dates never get the month-first warning', () => {
  it('ISO dates give no "read as month first" warning', () => {
    const text = 'Date,Description,Amount\n2026-03-04,HARDWARE SYNTH STORE,-42.10\n2026-03-08,BOOKSHOP SYNTH,-18.00\n';
    const result = parseCsvStatement(text);
    expect(result.rows).toHaveLength(2);
    expect(result.warnings.join(' | ')).not.toMatch(/Slash dates|month first/);
  });

  it('the ISO fixture file gives no month-first warning either', () => {
    const text = new TextDecoder().decode(fixtureBytes('iso-dates.csv'));
    const result = parseCsvStatement(text);
    expect(result.warnings.join(' | ')).not.toMatch(/Slash dates|month first/);
  });

  it('an ambiguous slash date still gets the warning', () => {
    const text = 'Date,Description,Amount\n03/04/2026,HARDWARE SYNTH STORE,-42.10\n03/08/2026,BOOKSHOP SYNTH,-18.00\n';
    const result = parseCsvStatement(text);
    expect(result.warnings.join(' | ')).toMatch(/Slash dates were read as MM\/DD\/YYYY/);
  });
});

describe('bug 6: the batch keeps its default account', () => {
  it('GET /api/import/batches/:id returns default_account_id', async () => {
    const res = await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))], A);
    expect(res.status).toBe(201);
    const { id } = await json(res);
    const info = await json(await app.request(`/api/import/batches/${id}`));
    expect(info.default_account_id).toBe(A);
  });

  it('GET returns null when no default account was chosen', async () => {
    const { id } = await json(await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))]));
    const info = await json(await app.request(`/api/import/batches/${id}`));
    expect(info.default_account_id).toBeNull();
  });
});

describe('bug 3: a ticked "Remember this" makes exactly one rule at commit', () => {
  it('learns one rule, counts it once, and it is source learned', async () => {
    const { id } = await json(await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))], A));
    const rows = (await json(await app.request(`/api/import/batches/${id}/rows`))).rows as Array<{ id: string; payee_clean: string }>;
    const grocery = rows.find((r) => r.payee_clean.toLowerCase().includes('grocery'))!;
    const patched = await app.request(`/api/import/rows/${grocery.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category_id: GROCERIES, remember: true }),
    });
    expect(patched.status).toBe(200);
    expect((await json(patched)).proposal.remember).toBe(true);
    await app.request(`/api/import/batches/${id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ all_pending: true }),
    });
    const res = await app.request(`/api/import/batches/${id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.created.rules).toBe(1);
    const rules = db.prepare("SELECT data FROM rules WHERE deleted_at IS NULL").all().map((r) => JSON.parse(String(r.data)));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ category_id: GROCERIES, source: 'learned', merchant_pattern: grocery.payee_clean.toLowerCase() });
  });
});

describe('bug 10: server messages are plain words, no field names', () => {
  it('an unknown default account gets a plain sentence', async () => {
    const res = await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))], NO_SUCH_ACCOUNT);
    expect(res.status).toBe(400);
    const message = (await json(res)).error.message as string;
    expect(message).not.toMatch(/[a-z]+_[a-z_]+/);
  });

  it('an unknown category gets a plain sentence', async () => {
    const { id } = await json(await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))], A));
    const rows = (await json(await app.request(`/api/import/batches/${id}/rows`))).rows as Array<{ id: string }>;
    const res = await app.request(`/api/import/rows/${rows[0]!.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category_id: NO_SUCH_ACCOUNT }),
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).not.toMatch(/[a-z]+_[a-z_]+/);
  });

  it('a bad approve body gets a plain sentence', async () => {
    const { id } = await json(await upload([file('bank.csv', fixtureBytes('bank-chequing.csv'))], A));
    const res = await app.request(`/api/import/batches/${id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nope: true }),
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).not.toMatch(/all_pending|row_ids/);
  });
});
