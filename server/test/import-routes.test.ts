import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, TEST_KEK, type TestDb, type TestApp } from './helpers.ts';
import { putLlmConfig } from '../llm/config.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { fixtureBytes, mockAi, parseSse, seedAccount, seedCategory, seedGroup, TEST_KEY, makePdf } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const GROUP = '33333333-3333-4333-8333-333333333333';
const GROCERIES = '44444444-4444-4444-8444-444444444444';

let t: TestDb;
let db: DatabaseSync;
let app: TestApp;
let ai: ReturnType<typeof mockAi>;

function file(name: string, bytes: Uint8Array | string, type = 'text/csv'): File {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return new File([data as BlobPart], name, { type });
}

function form(parts: File[], extra: Record<string, string> = {}): FormData {
  const fd = new FormData();
  for (const p of parts) fd.append('files', p);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
}

async function upload(parts: File[], extra: Record<string, string> = {}): Promise<Response> {
  return app.request('/api/import/batches', { method: 'POST', body: form(parts, extra) });
}

// Test bodies are read loosely on purpose: each assertion checks the shape it needs.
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
  ai = mockAi({ categories: [{ id: GROCERIES, name: 'Groceries' }] });
  app = makeApp(db, t.dir, false, {
    llmProviderFactory: () => ai.provider,
    importCaps: DEFAULT_CAPS,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  t.close();
});

describe('upload limits and types', () => {
  it('201 with a batch and per-file summaries (csv + ofx)', async () => {
    const res = await upload([file('bank-debit-credit.csv', fixtureBytes('bank-debit-credit.csv')), file('ofx-1x.ofx', fixtureBytes('ofx-1x.ofx'))], { default_account_id: A });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.status).toBe('parsed');
    expect(body.files.map((f: { kind: string }) => f.kind)).toEqual(['csv', 'ofx']);
    expect(body.files[0].rows).toBe(8);
    expect(body.files[1].rows).toBe(3);
  });

  it('more than 20 files: 400 invalid_input', async () => {
    const parts = Array.from({ length: 21 }, (_, i) => file(`f${i}.csv`, 'Date,Amount,Description\n'));
    const res = await upload(parts);
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('invalid_input');
  });

  it('one file over 10 MB: 413', async () => {
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    const res = await upload([file('big.csv', big)]);
    expect(res.status).toBe(413);
    expect((await json(res)).error.code).toBe('invalid_input');
  });

  it('total over 25 MB: 413', async () => {
    const chunk = new Uint8Array(9 * 1024 * 1024);
    const res = await upload([file('a.csv', chunk), file('b.csv', chunk), file('c.csv', chunk)]);
    expect(res.status).toBe(413);
  });

  it('wrong type (.exe): 400 with a plain reason, no batch made', async () => {
    const res = await upload([file('setup.exe', 'MZ\u0000')]);
    expect(res.status).toBe(400);
    expect((await json(res)).error.message).toContain('Only .csv, .ofx, .qfx and .pdf');
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_batches').get()?.n)).toBe(0);
  });

  it('an .exe renamed .csv is listed as skipped, the good file still imports', async () => {
    const binary = new Uint8Array([0x4d, 0x5a, 0x90, 0, 0, 0, 0xff, 0xfe, 0, 0, 1, 2, 3, 0, 0]);
    const res = await upload([file('evil.csv', binary), file('good.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')]);
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.files[0]).toMatchObject({ name: 'evil.csv', kind: null, skipped: true });
    expect(body.files[1]).toMatchObject({ name: 'good.csv', rows: 1 });
  });

  it('PDF with no AI key is listed as skipped with the plain warning', async () => {
    const pdf = makePdf(['STATEMENT', 'SHOP 1.00']);
    const noKey = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS });
    db.prepare('DELETE FROM llm_config').run();
    const res = await noKey.request('/api/import/batches', { method: 'POST', body: form([file('feb.pdf', pdf, 'application/pdf')]) });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.files[0]).toMatchObject({ name: 'feb.pdf', kind: 'pdf', skipped: true, rows: 0 });
    expect(body.files[0].warnings).toContain('PDF needs an AI key. Add one in Settings to read PDF statements.');
  });

  it('bad default_account_id: 400', async () => {
    const res = await upload([file('a.csv', 'Date,Description,Amount\n2026-01-05,X,-1.00\n')], { default_account_id: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });

  it('a filename with ../ and <script> is stored as a plain label and returned as escaped JSON text', async () => {
    const res = await upload([file('../../evil/<script>x</script>.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = JSON.parse(text) as { files: Array<{ name: string }> };
    // The "/" inside </script> is a path separator, so only the last part is kept.
    expect(body.files[0]!.name).toBe('script>.csv');
    expect(text).not.toContain('../');
  });
});

describe('batch flow over HTTP', () => {
  it('GET batch, GET rows with filters, PATCH a row, approve, commit, cancel', async () => {
    const up = await json(await upload([file('bank-debit-credit.csv', fixtureBytes('bank-debit-credit.csv'))], { default_account_id: A }));
    const id: string = up.id;

    const info = await json(await app.request(`/api/import/batches/${id}`));
    expect(info).toMatchObject({ status: 'parsed', row_count: 8, duplicate_count: 0, ai: { input_tokens: 0, cap_reached: false } });

    const rows = await json(await app.request(`/api/import/batches/${id}/rows?status=pending&duplicates=hide&limit=3`));
    expect(rows.total).toBe(8);
    expect(rows.rows).toHaveLength(3);
    expect(rows.rows[0]).toMatchObject({ is_duplicate: false, decided_by: 'none', status: 'pending' });

    const rowId = rows.rows[0].id;
    const patched = await json(
      await app.request(`/api/import/rows/${rowId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category_id: GROCERIES }),
      }),
    );
    expect(patched).toMatchObject({ decided_by: 'user', proposal: { category_id: GROCERIES } });

    const badCat = await app.request(`/api/import/rows/${rowId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category_id: '99999999-9999-4999-8999-999999999999' }),
    });
    expect(badCat.status).toBe(400);

    const approved = await json(await app.request(`/api/import/batches/${id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ all_pending: true }) }));
    expect(approved.approved).toBe(8);

    const commitRes = await app.request(`/api/import/batches/${id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(commitRes.status).toBe(200);
    const committed = await json(commitRes);
    expect(committed.committed).toBe(8);
    expect(committed.transactions).toHaveLength(8);

    const again = await app.request(`/api/import/batches/${id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(again.status).toBe(409);

    const del = await app.request(`/api/import/batches/${id}`, { method: 'DELETE' });
    expect(del.status).toBe(409); // committed batches cannot be cancelled
  });

  it('cancel an uncommitted batch: staging rows are gone', async () => {
    const up = await json(await upload([file('x.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A }));
    const del = await app.request(`/api/import/batches/${up.id}`, { method: 'DELETE' });
    expect(await json(del)).toEqual({ cancelled: true });
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_rows WHERE batch_id = ?').get(up.id)?.n)).toBe(0);
    expect(db.prepare('SELECT status FROM import_batches WHERE id = ?').get(up.id)?.status).toBe('cancelled');
  });

  it('approving a duplicate is refused (409)', async () => {
    const first = await json(await upload([file('a.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A }));
    await app.request(`/api/import/batches/${first.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"all_pending":true}' });
    await app.request(`/api/import/batches/${first.id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const second = await json(await upload([file('a.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A }));
    const rows = await json(await app.request(`/api/import/batches/${second.id}/rows?duplicates=show`));
    const res = await app.request(`/api/import/rows/${rows.rows[0].id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"status":"approved"}' });
    expect(res.status).toBe(409);
  });

  it('categorize over SSE: progress events in order, batch_done last, AI on the mock', async () => {
    const up = await json(await upload([file('bank-debit-credit.csv', fixtureBytes('bank-debit-credit.csv'))], { default_account_id: A }));
    const res = await app.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual(['progress', 'progress', 'batch_done']);
    expect(events[0]!.data).toMatchObject({ stage: 'rules' });
    expect(events[1]!.data).toMatchObject({ stage: 'ai' });
    expect(events[2]!.event).toBe('batch_done');
    expect(events[2]!.data).toMatchObject({ ai: true, cap_reached: false });
    const info = await json(await app.request(`/api/import/batches/${up.id}`));
    expect(info.ai.input_tokens).toBeGreaterThan(0);
  });

  it('categorize with no AI key: rules only, batch_done ai false (not 409)', async () => {
    db.prepare('DELETE FROM llm_config').run();
    const noKey = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS });
    const up = await json(await upload([file('bank-debit-credit.csv', fixtureBytes('bank-debit-credit.csv'))], { default_account_id: A }));
    const res = await noKey.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events.at(-1)).toMatchObject({ event: 'batch_done', data: { ai: false } });
    expect(ai.log.calls).toBe(0);
  });

  it('categorize on a committed batch: 409', async () => {
    const up = await json(await upload([file('x.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A }));
    await app.request(`/api/import/batches/${up.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"all_pending":true}' });
    await app.request(`/api/import/batches/${up.id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const res = await app.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(409);
  });

  it('daily cap reached: categorize returns 429 cap_reached before any AI call', async () => {
    const { addDailyUsed, dayKey } = await import('../import/caps.ts');
    addDailyUsed(db, dayKey(new Date()), 1_000_000, new Date());
    const up = await json(await upload([file('x.csv', 'Date,Description,Amount\n2026-01-05,SHOP,-1.00\n')], { default_account_id: A }));
    const res = await app.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(429);
    expect((await json(res)).error.code).toBe('cap_reached');
    expect(ai.log.calls).toBe(0);
  });
});

describe('end to end: CSV + OFX -> categorise -> approve -> commit -> sync pull', () => {
  it('the new transactions show up in GET /api/sync/pull with rev order, and nothing leaks', async () => {
    const logged: string[] = [];
    const spies = ['log', 'warn', 'error', 'info'].map((k) =>
      vi.spyOn(console, k as 'log').mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      }),
    );

    const up = await json(
      await upload([file('bank-debit-credit.csv', fixtureBytes('bank-debit-credit.csv')), file('ofx-1x.ofx', fixtureBytes('ofx-1x.ofx'))], { default_account_id: A }),
    );
    const sse = await app.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const events = parseSse(await sse.text());
    expect(events.at(-1)!.event).toBe('batch_done');

    await app.request(`/api/import/batches/${up.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"all_pending":true}' });
    const committed = await json(await app.request(`/api/import/batches/${up.id}/commit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    expect(committed.committed).toBe(11);

    const pull = await json(await app.request('/api/sync/pull?since_rev=0&limit=1000'));
    const txChanges = pull.changes.filter((c: { entity: string }) => c.entity === 'transactions');
    expect(txChanges).toHaveLength(11);
    const revs = txChanges.map((c: { rev: number }) => c.rev);
    expect(revs).toEqual([...revs].sort((a: number, b: number) => a - b));
    expect(txChanges[0].data).toMatchObject({ device_id: 'server' });

    // Nothing sensitive in logs or in any response from the flow.
    for (const line of logged) {
      expect(line).not.toContain('COFFEE SHOP');
      expect(line).not.toContain(TEST_KEY);
    }
    expect(JSON.stringify(pull)).not.toContain(TEST_KEY);
    spies.forEach((s) => s.mockRestore());
  });
});
