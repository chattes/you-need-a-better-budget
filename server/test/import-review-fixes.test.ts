// Tests for the statement import review fixes (VERIFY_c1 items 1-11, plus hard caps). Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { makeApp, makeTestDb, postJson, TEST_KEK, type TestApp, type TestDb } from './helpers.ts';
import { putLlmConfig } from '../llm/config.ts';
import type { ChatProvider } from '../llm/providers.ts';
import { createBatch, type UploadFile } from '../import/pipeline.ts';
import { categorizeBatch } from '../import/categorize.ts';
import { commitBatch } from '../import/commit.ts';
import { DEFAULT_CAPS } from '../import/caps.ts';
import { reconcileType } from '../import/type-rules.ts';
import { parseOfxStatement } from '../import/parse-ofx.ts';
import { capPageText, extractPdfPages, PDF_MAX_PAGES, parsePdfText } from '../import/parse-pdf.ts';
import { MAX_ROWS_PER_BATCH, MAX_ROWS_PER_FILE } from '../import/routes.ts';
import { parseCsv } from '../../shared/csv.ts';
import { parseAmountToCents as parseAmountCents } from '../../shared/money-parse.ts';
import { fixtureBytes, makePdf, makePdfPages, mockAi, seedAccount, seedCategory, seedGroup, seedRule, seedTag, TEST_KEY, textUpload } from './import-helpers.ts';

const NOW = new Date('2026-02-01T12:00:00.000Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '88888888-8888-4888-8888-888888888888';
const D = '99999999-9999-4999-8999-999999999999';
const GROUP = '33333333-3333-4333-8333-333333333333';
const GROCERIES = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const TAG = '66666666-6666-4666-8666-666666666666';
const TAG_GONE = '77777777-7777-4777-8777-777777777777';
const RULE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RULE_LEARNED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let t: TestDb;
let db: DatabaseSync;

beforeEach(() => {
  t = makeTestDb();
  db = t.db;
  seedAccount(db, A, 'Chequing 4321', 0);
  seedAccount(db, B, 'Savings 1111', 0);
  seedGroup(db, GROUP, 'Food');
  seedCategory(db, GROCERIES, 'Groceries', GROUP);
  seedCategory(db, OTHER, 'Other');
});
afterEach(() => t.close());

function stage(files: UploadFile[], account: string | null = A) {
  return createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: null }, files, account);
}

interface RowView {
  id: string;
  row_no: number;
  is_duplicate: boolean;
  payee_clean: string;
  amount_cents: number;
  date: string;
  decided_by: string;
  status: string;
  dedupe_key: string;
  account_id: string | null;
  proposal: Record<string, unknown> & { warnings?: string[]; flags?: string[]; type?: string; category_id?: string | null; needs_review?: boolean; tags?: string[] };
}

function rowsOf(batchId: string): RowView[] {
  return db
    .prepare('SELECT * FROM import_rows WHERE batch_id = ? ORDER BY row_no')
    .all(batchId)
    .map((r) => ({
      id: String(r.id),
      row_no: Number(r.row_no),
      is_duplicate: Number(r.is_duplicate) === 1,
      payee_clean: String(r.payee_clean),
      amount_cents: Number(r.amount_cents),
      date: String(r.date),
      decided_by: String(r.decided_by),
      status: String(r.status),
      dedupe_key: String(r.dedupe_key),
      account_id: r.account_id === null ? null : String(r.account_id),
      proposal: JSON.parse(String(r.proposal_json)) as RowView['proposal'],
    }));
}

function dupFlags(batchId: string): number[] {
  return rowsOf(batchId).map((r) => (r.is_duplicate ? 1 : 0));
}

function approveAll(batchId: string): void {
  db.prepare("UPDATE import_rows SET status = 'approved' WHERE batch_id = ? AND is_duplicate = 0 AND status = 'pending'").run(batchId);
}

function setProposal(rowId: string, patch: Record<string, unknown>): void {
  const row = db.prepare('SELECT proposal_json FROM import_rows WHERE id = ?').get(rowId);
  const merged = { ...(JSON.parse(String(row?.proposal_json ?? '{}')) as Record<string, unknown>), ...patch };
  db.prepare('UPDATE import_rows SET proposal_json = ? WHERE id = ?').run(JSON.stringify(merged), rowId);
}

function txs(): Array<Record<string, unknown> & { id: string }> {
  return db.prepare('SELECT id, data FROM transactions ORDER BY rev').all().map((r) => ({
    ...(JSON.parse(String(r.data)) as Record<string, unknown>),
    id: String(r.id),
  }));
}

function ruleCategory(id: string): unknown {
  const row = db.prepare('SELECT data FROM rules WHERE id = ?').get(id);
  return (JSON.parse(String(row?.data)) as { category_id?: unknown }).category_id;
}

function csvUpload(name: string, lines: string[]): UploadFile {
  return textUpload(name, `Date,Description,Amount\n${lines.join('\n')}\n`);
}

function ofxRow(date: string, amount: string, fitid: string, name: string): string {
  return `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${date}<TRNAMT>${amount}<FITID>${fitid}<NAME>${name}</STMTTRN>`;
}

function ofxFile(rows: string[]): string {
  return `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKACCTFROM><ACCTID>0012345678</BANKACCTFROM><BANKTRANLIST>${rows.join('')}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
}

/** A ChatProvider whose reply waits for `gate`. Used to hold a categorise run open. */
function gatedProvider(gate: Promise<void>): ChatProvider {
  return {
    name: 'mock',
    async *chat() {
      await gate;
      yield { type: 'text_delta', text: '[]' };
      yield { type: 'done', inputTokens: 1, outputTokens: 1, estimated: false };
    },
  } as unknown as ChatProvider;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

// ---------------------------------------------------------------- item 1: FITID alone is not enough
describe('item 1: FITID match alone is not a duplicate', () => {
  it('two purchases with reused FITID "0" in one file both import', async () => {
    const body = ofxFile([ofxRow('20260301', '-10.00', '0', 'SHOP ONE'), ofxRow('20260305', '-25.00', '0', 'SHOP TWO')]);
    const r = await stage([textUpload('reused.ofx', body)]);
    expect(dupFlags(r.id)).toEqual([0, 0]);
  });

  it('same FITID, different amount, against an earlier committed import: not a duplicate', async () => {
    const first = await stage([textUpload('a.ofx', ofxFile([ofxRow('20260301', '-10.00', '0', 'SHOP ONE')]))]);
    approveAll(first.id);
    commitBatch(db, first.id, {}, NOW);
    const second = await stage([textUpload('b.ofx', ofxFile([ofxRow('20260301', '-25.00', '0', 'SHOP TWO')]))]);
    expect(dupFlags(second.id)).toEqual([0]);
  });

  it('same FITID, same date, amount and account, re-imported: still a duplicate', async () => {
    const body = ofxFile([ofxRow('20260301', '-10.00', '0', 'SHOP ONE')]);
    const first = await stage([textUpload('a.ofx', body)]);
    approveAll(first.id);
    commitBatch(db, first.id, {}, NOW);
    const again = await stage([textUpload('a-again.ofx', body)]);
    expect(dupFlags(again.id)).toEqual([1]);
  });
});

// ---------------------------------------------------------------- item 2: dedupe key fixed at parse time
describe('item 2: dedupe key is stored once at parse time', () => {
  const GYM = ['2026-04-01,GYM,-10.00', '2026-04-01,GYM,-10.00'];

  it('new account created at commit: re-import of the same file is all duplicates (repeated row included)', async () => {
    const csv = 'Date,Description,Amount,Account\n2026-04-01,GYM,-10.00,Visa 9999\n2026-04-01,GYM,-10.00,Visa 9999\n';
    const first = await stage([textUpload('visa.csv', csv)], null);
    expect(dupFlags(first.id)).toEqual([0, 0]);
    approveAll(first.id);
    commitBatch(db, first.id, { create_missing: { accounts: [{ name: 'Visa 9999', type: 'credit_card' }] } }, NOW);
    const again = await stage([textUpload('visa-again.csv', csv)], null);
    expect(dupFlags(again.id)).toEqual([1, 1]);
  });

  it('2 identical rows, payee of row 2 edited, commit, re-import: all duplicates, commit wrote the staged keys', async () => {
    const r = await stage([csvUpload('gym.csv', GYM)]);
    expect(dupFlags(r.id)).toEqual([0, 0]);
    const staged = rowsOf(r.id).map((x) => x.dedupe_key);
    db.prepare("UPDATE import_rows SET payee_clean = 'gym edited' WHERE batch_id = ? AND row_no = 2").run(r.id);
    approveAll(r.id);
    commitBatch(db, r.id, {}, NOW);
    expect(txs().map((x) => x.import_id)).toEqual(staged);
    const again = await stage([csvUpload('gym-again.csv', GYM)]);
    expect(dupFlags(again.id)).toEqual([1, 1]);
  });
});

// ---------------------------------------------------------------- item 3: letters in amounts
describe('item 3: amount text with unknown letters is refused', () => {
  it.each(['1e3', '12.34 AB', '12.34 XYZ', '12.3a', 'abc12'])('%s is not an amount (null)', (text) => {
    expect(parseAmountCents(text)).toBeNull();
  });

  it.each([
    ['12.34 DR', -1234],
    ['12.34CR', 1234],
    ['$1,234.56', 123456],
    ['(12.34)', -1234],
    ['CAD 12.34', 1234],
    ['12.34 USD', 1234],
    ['€5.00', 500],
  ])('%s -> %i', (text, cents) => {
    expect(parseAmountCents(text)).toBe(cents);
  });

  it('an OFX row with "1e3" is dropped as no_amount, not read as 13.00', () => {
    const r = parseOfxStatement(ofxFile([ofxRow('20260301', '1e3', 'X1', 'ODD')]));
    expect(r.rows).toHaveLength(0);
    expect(r.dropped.no_amount).toBe(1);
  });
});


// ---------------------------------------------------------------- item 4: type and sign
describe('item 4: type must match sign', () => {
  it.each([
    [-1000, 'expense', [], false, 'expense', false],
    [-1000, 'income', [], false, 'expense', false],
    [1000, 'expense', [], false, 'income', false],
    [1000, 'expense', ['refund'], false, 'refund', false],
    [1000, 'income', [], false, 'income', false],
    [-1000, 'refund', [], false, 'expense', true],
    [-50000, 'expense', ['credit_card_payment'], false, 'transfer', true],
    [-50000, 'expense', ['credit_card_payment'], true, 'transfer', false],
    [-50000, 'transfer', ['credit_card_payment'], true, 'transfer', false],
  ])('amount %i, type %s, flags %j, paired %s -> %s (review %s)', (amount, type, flags, paired, want, review) => {
    const out = reconcileType(amount, type, flags, paired);
    expect(out.type).toBe(want);
    expect(out.needsReview).toBe(review);
  });

  it('a flagged card payment is never typed expense, and an unpaired one gets a reason', () => {
    const out = reconcileType(-50000, 'expense', ['credit_card_payment'], false);
    expect(out.type).not.toBe('expense');
    expect(out.warning).toMatch(/^card_payment_unpaired/);
  });

  it('AI reply: negative+income is expense, positive+expense is income or refund, with a reason in warnings', async () => {
    const r = await stage([csvUpload('mix.csv', ['2026-01-05,COFFEE SHOP,-4.50', '2026-01-06,REFUND STORE,12.00', '2026-01-07,CARD PAYMENT,-500.00'])]);
    const ai = mockAi({
      categories: [],
      decide: (payload) =>
        payload.rows.map((row) => {
          if (/coffee/.test(row.payee_clean)) return { i: row.i, type: 'income', category_id: null, flags: [], confidence: 0.9 };
          if (/refund/.test(row.payee_clean)) return { i: row.i, type: 'expense', category_id: null, flags: ['refund'], confidence: 0.9 };
          return { i: row.i, type: 'expense', category_id: null, flags: ['credit_card_payment'], confidence: 0.9 };
        }),
    });
    await categorizeBatch({ db, batchId: r.id, now: NOW, caps: DEFAULT_CAPS, provider: ai.provider, emit: () => {} });
    const [coffee, refund, card] = rowsOf(r.id);
    expect(coffee!.proposal.type).toBe('expense');
    expect(coffee!.proposal.warnings?.join(' ')).toContain('type_sign_mismatch');
    expect(refund!.proposal.type).toBe('refund');
    expect(refund!.proposal.warnings?.join(' ')).toContain('type_sign_mismatch');
    expect(card!.proposal.type).toBe('transfer');
    expect(card!.decided_by).toBe('none');
    expect(card!.proposal.flags).toContain('credit_card_payment');
    expect(card!.proposal.warnings?.join(' ')).toContain('card_payment_unpaired');
  });

  it('commit normalises inconsistent types instead of writing them, and says how many', async () => {
    const r = await stage([csvUpload('g.csv', ['2026-01-05,SHOP,-20.00', '2026-01-06,PAY,50.00', '2026-01-07,CARD PAY,-300.00'])]);
    const [a, b, c] = rowsOf(r.id);
    setProposal(a!.id, { type: 'income', category_id: null, tags: [], flags: [], confidence: 0.9 });
    setProposal(b!.id, { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0.9 });
    setProposal(c!.id, { type: 'expense', category_id: null, tags: [], flags: ['credit_card_payment'], confidence: 0.9 });
    approveAll(r.id);
    const out = commitBatch(db, r.id, {}, NOW) as unknown as { normalised_types: number };
    const written = txs().map((x) => [x.amount, x.type]);
    expect(written).toEqual([
      [-2000, 'expense'],
      [5000, 'income'],
      [-30000, 'transfer'],
    ]);
    expect(out.normalised_types).toBe(3);
  });
});

// ---------------------------------------------------------------- item 5: PDF total sign flipped
describe('item 5: PDF statement total with flipped sign is flagged, rows need review', () => {
  const flipped = JSON.stringify({
    rows: [
      { date: '2026-01-05', amount: -10000, description: 'SHOP ONE' },
      { date: '2026-01-06', amount: -5000, description: 'SHOP TWO' },
    ],
    statement_total_cents: 15000,
  });

  it('parse: rows add to minus the total -> pdf_total_sign_mismatch, every row needs review, no flip', async () => {
    const r = await parsePdfText(['page'], async () => flipped);
    expect(r.warnings.join(' ')).toContain('pdf_total_sign_mismatch');
    expect(r.rows.map((x) => x.amountCents)).toEqual([-10000, -5000]);
    expect(r.rows.every((x) => x.needsReview === true)).toBe(true);
  });

  it('parse: matching sign has no mismatch warning', async () => {
    const ok = JSON.stringify({
      rows: [
        { date: '2026-01-05', amount: -10000, description: 'SHOP ONE' },
        { date: '2026-01-06', amount: -5000, description: 'SHOP TWO' },
      ],
      statement_total_cents: -15000,
    });
    const r = await parsePdfText(['page'], async () => ok);
    expect(r.warnings.join(' ')).not.toContain('pdf_total_sign_mismatch');
    expect(r.rows.some((x) => x.needsReview)).toBe(false);
  });

  it('upload: the rows are staged as needs review, and categorise does not auto-decide them', async () => {
    const ai = mockAi({ categories: [{ id: GROCERIES, name: 'Groceries' }], pdfReply: flipped });
    const pdf: UploadFile = { label: 'feb.pdf', kind: 'pdf', bytes: makePdf(['SHOP ONE 100.00']), text: null };
    const r = await createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: ai.provider }, [pdf], A);
    expect(String((r.files[0] as { warnings: string[] }).warnings.join(' '))).toContain('pdf_total_sign_mismatch');
    const rows = rowsOf(r.id);
    expect(rows.every((x) => x.proposal.needs_review === true)).toBe(true);
    await categorizeBatch({ db, batchId: r.id, now: NOW, caps: DEFAULT_CAPS, provider: ai.provider, emit: () => {} });
    expect(rowsOf(r.id).every((x) => x.decided_by === 'none')).toBe(true);
  });
});

// ---------------------------------------------------------------- item 6: concurrency
describe('item 6: sorting blocks edits, and categorise never overwrites the user', () => {
  it('while categorizing: PATCH, approve and commit are refused with 409 "Sorting is still running."', async () => {
    const up = await stage([csvUpload('c.csv', ['2026-01-05,SHOP,-1.00'])]);
    const rowId = rowsOf(up.id)[0]!.id;
    db.prepare("UPDATE import_batches SET status = 'categorizing' WHERE id = ?").run(up.id);
    const app: TestApp = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS });

    const patch = await app.request(`/api/import/rows/${rowId}`, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ status: 'approved' }) });
    expect(patch.status).toBe(409);
    expect((await patch.json()).error).toMatchObject({ code: 'conflict', message: 'Sorting is still running.' });

    const approve = await postJson(app, `/api/import/batches/${up.id}/approve`, { all_pending: true });
    expect(approve.status).toBe(409);
    expect((await approve.json()).error.message).toBe('Sorting is still running.');

    const commit = await postJson(app, `/api/import/batches/${up.id}/commit`, {});
    expect(commit.status).toBe(409);
    expect((await commit.json()).error.message).toBe('Sorting is still running.');
    expect(txs()).toHaveLength(0);
    expect(db.prepare('SELECT status FROM import_rows WHERE id = ?').get(rowId)?.status).toBe('pending');
  });

  it('commit called directly during categorizing is refused and writes nothing', async () => {
    const up = await stage([csvUpload('c.csv', ['2026-01-05,SHOP,-1.00'])]);
    approveAll(up.id);
    db.prepare("UPDATE import_batches SET status = 'categorizing' WHERE id = ?").run(up.id);
    expect(() => commitBatch(db, up.id, {}, NOW)).toThrow('Sorting is still running.');
    expect(txs()).toHaveLength(0);
  });

  it('a user decision made during the AI run is kept (categorise skips decided_by user)', async () => {
    const r = await stage([csvUpload('g.csv', ['2026-01-05,GROCERY MART,-30.00', '2026-01-06,GROCERY DEPOT,-20.00'])]);
    const first = rowsOf(r.id)[0]!;
    const ai = mockAi({ categories: [{ id: GROCERIES, name: 'Groceries' }] });
    let rulesEvents = 0;
    await categorizeBatch({
      db,
      batchId: r.id,
      now: NOW,
      caps: DEFAULT_CAPS,
      provider: ai.provider,
      emit: (event, data) => {
        // Simulated race: the user picks a category while the AI step is about to run.
        if (event === 'progress' && data.stage === 'rules' && rulesEvents++ === 0) {
          db.prepare("UPDATE import_rows SET decided_by = 'user', proposal_json = ? WHERE id = ?").run(
            JSON.stringify({ occurrence: 1, account_name: null, type: 'expense', category_id: OTHER, tags: [], flags: [], confidence: 1 }),
            first.id,
          );
        }
      },
    });
    const after = rowsOf(r.id)[0]!;
    expect(after.decided_by).toBe('user');
    expect(after.proposal.category_id).toBe(OTHER);
  });

  it('a batch committed during categorise stays committed (final status update is compare-and-set)', async () => {
    const r = await stage([csvUpload('g.csv', ['2026-01-05,GROCERY MART,-30.00'])]);
    const ai = mockAi({ categories: [{ id: GROCERIES, name: 'Groceries' }] });
    let rulesEvents = 0;
    await categorizeBatch({
      db,
      batchId: r.id,
      now: NOW,
      caps: DEFAULT_CAPS,
      provider: ai.provider,
      emit: (event, data) => {
        if (event === 'progress' && data.stage === 'rules' && rulesEvents++ === 0) {
          db.prepare("UPDATE import_batches SET status = 'committed' WHERE id = ?").run(r.id);
        }
      },
    });
    expect(db.prepare('SELECT status FROM import_batches WHERE id = ?').get(r.id)?.status).toBe('committed');
  });

  it('delete during a categorise run is still 409', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app: TestApp = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS, llmProviderFactory: () => gatedProvider(gate) });
    putLlmConfig(db, TEST_KEK, { provider: 'openai_compatible', base_url: 'http://127.0.0.1:9/v1', model: 'test-model', api_key: TEST_KEY }, NOW);
    const up = await stage([csvUpload('g.csv', ['2026-01-05,GROCERY MART,-30.00'])]);
    const run = await app.request(`/api/import/batches/${up.id}/categorize`, { method: 'POST', headers: JSON_HEADERS, body: '{}' });
    const del = await app.request(`/api/import/batches/${up.id}`, { method: 'DELETE' });
    expect(del.status).toBe(409);
    release();
    await run.text();
  });
});

// ---------------------------------------------------------------- item 7: learned rules vs user rules
describe('item 7: learned rules never overwrite a user rule', () => {
  function decideAll(batchId: string, categoryId: string): void {
    db.prepare("UPDATE import_rows SET decided_by = 'user', proposal_json = ? WHERE batch_id = ?").run(
      JSON.stringify({ occurrence: 1, account_name: null, type: 'expense', category_id: categoryId, tags: [], flags: [], confidence: 1 }),
      batchId,
    );
    approveAll(batchId);
  }

  it('a user rule with the same pattern is kept and the learned one is counted as skipped', async () => {
    seedRule(db, RULE, 'coffee shop', GROCERIES, 'user');
    const r = await stage([csvUpload('cs.csv', ['2026-01-05,COFFEE SHOP,-4.50', '2026-01-06,COFFEE SHOP,-3.00'])]);
    decideAll(r.id, OTHER);
    const out = commitBatch(db, r.id, {}, NOW) as unknown as { created: { rules: number }; rules_skipped: number };
    expect(ruleCategory(RULE)).toBe(GROCERIES);
    expect(out.created.rules).toBe(0);
    expect(out.rules_skipped).toBe(1);
  });

  it('an older learned rule with the same pattern is updated to the new category', async () => {
    seedRule(db, RULE_LEARNED, 'gym', GROCERIES, 'learned');
    const r = await stage([csvUpload('gym.csv', ['2026-01-05,GYM,-10.00', '2026-01-06,GYM,-10.00'])]);
    decideAll(r.id, OTHER);
    commitBatch(db, r.id, {}, NOW);
    expect(ruleCategory(RULE_LEARNED)).toBe(OTHER);
  });
});

// ---------------------------------------------------------------- item 8: tags
describe('item 8: commit writes the row tags', () => {
  it('known tag ids are written, unknown ids are ignored', async () => {
    seedTag(db, TAG, 'Work');
    const r = await stage([csvUpload('t.csv', ['2026-01-05,SHOP,-1.00'])]);
    const row = rowsOf(r.id)[0]!;
    setProposal(row.id, { tags: [TAG, TAG_GONE], type: 'expense', category_id: null, flags: [], confidence: 1 });
    approveAll(r.id);
    commitBatch(db, r.id, {}, NOW);
    expect(txs()[0]!.tags).toEqual([TAG]);
  });
});

// ---------------------------------------------------------------- item 9: OFX with several accounts
describe('item 9: OFX with several statements and accounts', () => {
  const body = () => new TextDecoder().decode(fixtureBytes('ofx-two-accounts.ofx'));

  it('parser reads the bank STMTRS and the card CCSTMTRS, each row keeps its own account hint', () => {
    const r = parseOfxStatement(body());
    expect(r.rows.map((x) => x.amountCents)).toEqual([-1250, 50000, -8810, -4000]);
    expect(r.rows.map((x) => x.accountHint?.acctId)).toEqual(['11112222', '11112222', '33334444', '33334444']);
    expect(r.accounts.map((x) => x.acctId)).toEqual(['11112222', '33334444']);
  });

  it('upload: each row lands on its own account, and the file lists every account found', async () => {
    seedAccount(db, C, 'Chequing 2222', 0);
    seedAccount(db, D, 'Visa 4444', 0);
    const r = await stage([textUpload('two.ofx', body())], null);
    const accountIds = rowsOf(r.id).map((x) => x.account_id);
    expect(accountIds).toEqual([C, C, D, D]);
    expect((r.files[0] as unknown as { accounts_found: unknown[] }).accounts_found).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- item 10: PDF limits
describe('item 10: PDF pages and text are not cut silently', () => {
  it('a page longer than one AI call is sent in full, in pieces under the call limit', async () => {
    const sent: string[] = [];
    const r = await parsePdfText(['x'.repeat(30000)], async (chunk) => {
      sent.push(chunk);
      return '{"rows":[],"statement_total_cents":null}';
    });
    expect(sent.every((c) => c.length <= 12000)).toBe(true);
    expect(sent.join('').split('x').length - 1).toBe(30000);
    expect(r.warnings.join(' ')).not.toContain('pdf_truncated');
  });

  it('more than 15 AI calls: first 15 are made, and pdf_truncated says how many pages were skipped', async () => {
    const pages = Array.from({ length: 100 }, (_, i) => `page ${i + 1} text`);
    const calls: string[] = [];
    const r = await parsePdfText(pages, async (chunk) => {
      calls.push(chunk);
      return '{"rows":[],"statement_total_cents":null}';
    });
    expect(calls).toHaveLength(15);
    const text = r.warnings.join(' ');
    expect(text).toContain('pdf_truncated');
    expect(text).toContain('55 pages');
  });

  it('the PDF page cap is 100', () => {
    expect(PDF_MAX_PAGES).toBe(100);
  });

  it('extractPdfPages reads only the first 100 pages and reports the total', async () => {
    const pdf = makePdfPages(Array.from({ length: 101 }, (_, i) => [`page ${i + 1} line`]));
    const got = await extractPdfPages(pdf);
    expect(got.pages).toHaveLength(100);
    expect(got.totalPages).toBe(101);
  });

  it('upload of a 101-page PDF warns pdf_too_long', async () => {
    const ai = mockAi({ categories: [], pdfReply: '{"rows":[],"statement_total_cents":null}' });
    const pdf: UploadFile = { label: 'long.pdf', kind: 'pdf', bytes: makePdfPages(Array.from({ length: 101 }, (_, i) => [`line ${i + 1}`])), text: null };
    const r = await createBatch({ db, now: NOW, caps: DEFAULT_CAPS, provider: ai.provider }, [pdf], A);
    expect(String((r.files[0] as { warnings: string[] }).warnings.join(' '))).toContain('pdf_too_long');
  });

  it('extracted text over 1 MB is cut at a page boundary, and the skipped pages are counted', () => {
    const capped = capPageText(['a'.repeat(600_000), 'b'.repeat(600_000), 'c'], 1_000_000);
    expect(capped.pages).toEqual(['a'.repeat(600_000)]);
    expect(capped.skipped).toBe(2);
  });
});

// ---------------------------------------------------------------- hard row caps
describe('hard caps on rows (413 invalid_input)', () => {
  function formOf(files: File[]): FormData {
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    return fd;
  }
  function csvFile(name: string, rows: number): File {
    const text = 'Date,Description,Amount\n' + Array.from({ length: rows }, (_, i) => `2026-01-${String((i % 28) + 1).padStart(2, '0')},SHOP ${i},-1.00`).join('\n') + '\n';
    return new File([new TextEncoder().encode(text) as BlobPart], name, { type: 'text/csv' });
  }

  it('the production limits are 50,000 rows per file and 100,000 per batch', () => {
    expect(MAX_ROWS_PER_FILE).toBe(50_000);
    expect(MAX_ROWS_PER_BATCH).toBe(100_000);
  });

  it('a file over the per-file row cap: 413 "Too many rows. Split the file."', async () => {
    const app = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS, importLimits: { maxRowsPerFile: 3, maxRowsPerBatch: 100_000 } });
    const res = await app.request('/api/import/batches', { method: 'POST', body: formOf([csvFile('four.csv', 4)]) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_input', message: 'Too many rows. Split the file.' } });
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM import_batches').get()?.n)).toBe(0);
  });

  it('files that add up over the per-batch row cap: 413, and a file exactly at the cap is fine', async () => {
    const app = makeApp(db, t.dir, false, { importCaps: DEFAULT_CAPS, importLimits: { maxRowsPerFile: 100, maxRowsPerBatch: 5 } });
    const over = await app.request('/api/import/batches', { method: 'POST', body: formOf([csvFile('a.csv', 3), csvFile('b.csv', 3)]) });
    expect(over.status).toBe(413);
    const exact = await app.request('/api/import/batches', { method: 'POST', body: formOf([csvFile('c.csv', 3), csvFile('d.csv', 2)]) });
    expect(exact.status).toBe(201);
  });
});

// ---------------------------------------------------------------- item 11: app-format CSV amounts
describe('item 11: app-format CSV amount cells', () => {
  it('(12.34) is negative, and a comma decimal is refused, not read as 12,50 -> 1250', () => {
    const r = parseCsv('Date,Amount,Description\n2026-01-05,(12.34),X\n2026-01-06,"12,50",Y\n2026-01-07,-7.00,Z\n');
    expect(r.rows.map((x) => x.amount)).toEqual([-1234, -700]);
    expect(r.errors).toHaveLength(1);
  });
});

