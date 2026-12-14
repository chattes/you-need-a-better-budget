// @vitest-environment node
// Store checks for the import bugs found in the browser test (e0b): Remember this, Continue keeps the account,
// Add to my budget explains a blocked step.
import { describe, expect, it, vi } from 'vitest';
import type { BatchInfo, ImportRow } from '$lib/api/import-client';
import { COPY } from '$lib/components/import/copy';
import { ImportFlow, SESSION_KEY, type FlowDeps, type ImportApi } from '$lib/stores/import-flow';

function row(id: string, over: Partial<ImportRow> = {}): ImportRow {
  return {
    id,
    source_file: 'jan.csv',
    row_no: 1,
    date: '2026-03-03',
    amount_cents: -1000,
    description_raw: 'GROCERY MART SYNTH',
    payee_clean: 'grocery mart synth',
    payee_name: 'Grocery Mart Synth',
    is_duplicate: false,
    decided_by: 'rule',
    proposal: { type: 'expense', category_id: 'c1', tags: [], flags: [], confidence: 0.9 },
    status: 'pending',
    account_id: 'acc-1',
    ...over,
  };
}

function batch(over: Partial<BatchInfo> = {}): BatchInfo {
  return {
    id: 'b1',
    status: 'parsed',
    row_count: 1,
    duplicate_count: 0,
    default_account_id: null,
    ai: { input_tokens: 0, output_tokens: 0, cap_tokens: 400000, cap_reached: false },
    ...over,
  };
}

function makeFlow(opts: { rows?: ImportRow[]; batchInfo?: Partial<BatchInfo>; saved?: boolean } = {}) {
  let rows = opts.rows ?? [row('r1')];
  const session = new Map<string, string>(opts.saved ? [[SESSION_KEY, 'b1']] : []);
  const api = {
    createBatch: vi.fn(),
    getBatch: vi.fn(async () => batch(opts.batchInfo)),
    categorize: vi.fn(),
    getRows: vi.fn(async () => ({ rows, total: rows.length })),
    patchRow: vi.fn(async (id: string, patch: { remember?: boolean; category_id?: string | null }) => {
      const current = rows.find((r) => r.id === id)!;
      const next: ImportRow = {
        ...current,
        proposal: {
          ...current.proposal,
          ...(patch.remember !== undefined ? { remember: patch.remember } : {}),
          ...(patch.category_id !== undefined ? { category_id: patch.category_id } : {}),
        },
      };
      rows = rows.map((r) => (r.id === id ? next : r));
      return next;
    }),
    approve: vi.fn(async (_id: string, body: { row_ids?: string[] }) => {
      const ids = new Set(body.row_ids ?? []);
      rows = rows.map((r) => (ids.has(r.id) ? { ...r, status: 'approved' } : r));
      return { approved: ids.size };
    }),
    commit: vi.fn(),
    deleteBatch: vi.fn(),
    getServerState: vi.fn(),
  } as unknown as ImportApi & { [K in keyof ImportApi]: ReturnType<typeof vi.fn> };
  const deps: FlowDeps = {
    api,
    syncNow: vi.fn(async () => ({ outcome: 'synced' })),
    reloadStores: vi.fn(async () => {}),
    createAccount: vi.fn(async () => 'acc-new'),
    session: {
      getItem: (k) => session.get(k) ?? null,
      setItem: (k, v) => void session.set(k, v),
      removeItem: (k) => void session.delete(k),
    },
  };
  const flow = new ImportFlow(deps);
  return { flow, api, session };
}

/** A flow on the review step, reached the way a page reload does it (Continue on a sorted batch). */
async function reviewFlow(rows: ImportRow[]) {
  const made = makeFlow({ rows, saved: true, batchInfo: { status: 'ready' } });
  await made.flow.checkResume();
  await made.flow.continueResume();
  return made;
}

describe('bug 3: "Remember this" is saved on the server', () => {
  it('setRemember sends remember: true as its own PATCH, after the category was chosen', async () => {
    const { flow, api } = await reviewFlow([row('r1', { decided_by: 'user', proposal: { type: 'expense', category_id: 'c9', tags: [], flags: [], confidence: 1 } })]);
    await flow.setRemember('r1', true);
    expect(api.patchRow).toHaveBeenCalledWith('r1', { remember: true });
    expect(flow.state.rows[0]!.proposal.remember).toBe(true);
  });

  it('unticking sends remember: false', async () => {
    const { flow, api } = await reviewFlow([row('r1')]);
    await flow.setRemember('r1', false);
    expect(api.patchRow).toHaveBeenLastCalledWith('r1', { remember: false });
  });
});

describe('bug 6: Continue keeps the chosen account', () => {
  it('restores default_account_id from the saved batch (sorted batch)', async () => {
    const { flow } = makeFlow({ saved: true, batchInfo: { status: 'ready', default_account_id: 'acc-1' } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.stage).toBe('review');
    expect(flow.state.defaultAccountId).toBe('acc-1');
  });

  it('restores it for an unsorted batch too', async () => {
    const { flow } = makeFlow({ saved: true, batchInfo: { status: 'parsed', default_account_id: 'acc-1' } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.stage).toBe('parsed');
    expect(flow.state.defaultAccountId).toBe('acc-1');
  });

  it('stays null when the batch had no account', async () => {
    const { flow } = makeFlow({ saved: true, batchInfo: { status: 'parsed', default_account_id: null } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.defaultAccountId).toBeNull();
  });
});

describe('bug 7: Add to my budget always says why it did not open', () => {
  it('sorted rows not approved yet: plain message says to approve them, step does not open', async () => {
    const { flow } = await reviewFlow([row('r1')]);
    expect(flow.openConfirm()).toBe(false);
    expect(flow.state.commitError).toBe(COPY.approveReadyFirst(1));
    expect(flow.state.confirmOpen).toBe(false);
  });

  it('nothing approved and nothing left to approve: plain message, step does not open', async () => {
    const { flow } = await reviewFlow([row('r1', { status: 'skipped' })]);
    expect(flow.openConfirm()).toBe(false);
    expect(flow.state.commitError).toBe(COPY.approveFirst);
  });

  it('a row still needing a look: message says so and the list jumps to Needs a look', async () => {
    const { flow } = await reviewFlow([row('r1', { status: 'approved' }), row('r2', { decided_by: 'none', proposal: { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0 } })]);
    flow.setFilter('all');
    expect(flow.openConfirm()).toBe(false);
    expect(flow.state.commitError).toBe(COPY.stillNeedLook(1));
    expect(flow.state.filter).toBe('needs');
  });

  it('opens when every row is approved or left alone', async () => {
    const { flow } = await reviewFlow([row('r1', { status: 'approved' })]);
    expect(flow.openConfirm()).toBe(true);
    expect(flow.state.confirmOpen).toBe(true);
  });
});
