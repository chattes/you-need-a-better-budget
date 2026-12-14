// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type {
  BatchInfo,
  CategorizeHandlers,
  CreateBatchResponse,
  ImportRow,
  RowsQuery,
  ServerState,
} from '$lib/api/import-client';
import { ApiError, NetworkError } from '$lib/storage/api';
import { COPY } from '$lib/components/import/copy';
import { ImportFlow, SESSION_KEY, StageError, TRANSITIONS, type FlowDeps, type ImportApi } from '$lib/stores/import-flow';

// ---- fakes -------------------------------------------------------------------------------

function row(i: number, over: Partial<ImportRow> = {}): ImportRow {
  return {
    id: `r${i}`,
    source_file: 'jan.csv',
    row_no: i,
    date: '2026-01-10',
    amount_cents: -1000,
    description_raw: `SHOP ${i}`,
    payee_clean: `shop ${i}`,
    payee_name: `Shop ${i}`,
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
    default_account_id: null,
    row_count: 3,
    duplicate_count: 0,
    ai: { input_tokens: 0, output_tokens: 0, cap_tokens: 400000, cap_reached: false },
    ...over,
  };
}

function session(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
}

interface Fakes {
  api: { [K in keyof ImportApi]: ReturnType<typeof vi.fn> };
  calls: string[];
  rows: ImportRow[];
  deps: FlowDeps;
  sess: ReturnType<typeof session>;
}

/** Builds a flow with fake services. `rows` is the batch's rows; the fake pages them like the server. */
function makeFlow(opts: { rows?: ImportRow[]; batchInfo?: Partial<BatchInfo>; sync?: string; sessionInit?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const f: Fakes = {
    api: {} as Fakes['api'],
    calls,
    rows: opts.rows ?? [row(1), row(2), row(3)],
    deps: {} as FlowDeps,
    sess: session(opts.sessionInit),
  };

  const createBatch = vi.fn(async (files: File[], accountId: string | null): Promise<CreateBatchResponse> => {
    calls.push('createBatch');
    return {
      id: 'b1',
      status: 'parsed',
      files: files.map((x) => ({
        name: x.name,
        kind: 'csv',
        rows: 3,
        duplicates: 0,
        skipped: false,
        account_guess: { accountId, name: null, last4: null, matchedBy: accountId ? 'default' : null },
        period: { start: '2026-01-01', end: '2026-01-31' },
        warnings: [],
      })),
      ai: { input_tokens: 0, output_tokens: 0 },
    };
  });
  const getBatch = vi.fn(async (): Promise<BatchInfo> => batch(opts.batchInfo));
  const categorize = vi.fn(async (_id: string, h: CategorizeHandlers) => {
    calls.push('categorize');
    if (h.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    h.onProgress?.({ stage: 'rules', done: 3, total: 3, tokens_used: 0 });
    h.onDone?.({ ready: 3, needs_review: 0, ai: { input_tokens: 10, output_tokens: 2 }, cap_reached: false });
  });
  const getRows = vi.fn(async (_id: string, q: RowsQuery) => {
    const limit = q.limit ?? 200;
    const offset = q.offset ?? 0;
    return { rows: f.rows.slice(offset, offset + limit), total: f.rows.length };
  });
  const patchRow = vi.fn(async (id: string, patch: Partial<ImportRow> & { category_id?: string | null }) => {
    const current = f.rows.find((r) => r.id === id);
    if (!current) throw new ApiError(404, 'not_found', 'No such row.');
    const next = { ...current, ...(patch.status ? { status: patch.status } : {}), ...(patch.payee_clean ? { payee_clean: patch.payee_clean } : {}) };
    f.rows = f.rows.map((r) => (r.id === id ? (next as ImportRow) : r));
    return next as ImportRow;
  });
  const approve = vi.fn(async (_id: string, body: { row_ids?: string[] }) => {
    calls.push('approve');
    const ids = new Set(body.row_ids ?? []);
    f.rows = f.rows.map((r) => (ids.has(r.id) ? { ...r, status: 'approved' } : r));
    return { approved: ids.size };
  });
  const commit = vi.fn(async () => {
    calls.push('commit');
    return { committed: 2, created: { accounts: 0, categories: 0, groups: 0, rules: 1 }, transactions: ['t1', 't2'] };
  });
  const deleteBatch = vi.fn(async () => {
    calls.push('deleteBatch');
    return { cancelled: true as const };
  });
  const getServerState = vi.fn(async (): Promise<ServerState> => ({
    auth_required: false,
    llm: { configured: true, provider: 'anthropic', model: 'm', key_last4: '1234', usable: true },
    sample_active: false,
  }));

  f.api = { createBatch, getBatch, categorize, getRows, patchRow, approve, commit, deleteBatch, getServerState } as unknown as Fakes['api'];

  const syncNow = vi.fn(async () => {
    calls.push('syncNow');
    return { outcome: opts.sync ?? 'synced' };
  });
  const reloadStores = vi.fn(async () => {
    calls.push('reloadStores');
  });
  const createAccount = vi.fn(async ({ name }: { name: string }) => {
    calls.push(`createAccount:${name}`);
    return 'new-acc';
  });

  f.deps = { api: f.api as unknown as ImportApi, syncNow, reloadStores, createAccount, session: f.sess };
  const flow = new ImportFlow(f.deps);
  return { flow, f, calls, fns: { createBatch, getBatch, categorize, getRows, patchRow, approve, commit, deleteBatch, getServerState, syncNow, reloadStores, createAccount } };
}

function file(name: string, size = 100): File {
  return new File([new Uint8Array(size)], name, { type: 'text/csv' });
}

// ---- tests -------------------------------------------------------------------------------

describe('stage moves', () => {
  it('rejects a move the table does not allow', () => {
    const { flow } = makeFlow();
    expect(() => flow.goTo('committing')).toThrow(StageError);
    expect(flow.state.stage).toBe('idle');
  });

  it('done can only go back to idle, and error can go back to a working stage', () => {
    expect(TRANSITIONS.done).toEqual(['idle']);
    expect(TRANSITIONS.error).toEqual(expect.arrayContaining(['idle', 'parsed', 'review', 'committing']));
  });
});

describe('step 1: add files and read them', () => {
  it('refuses to read with no files', async () => {
    const { flow, fns } = makeFlow();
    await flow.readStatements();
    expect(flow.state.fileError).toBe(COPY.noFiles);
    expect(fns.createBatch).not.toHaveBeenCalled();
    expect(flow.state.stage).toBe('idle');
  });

  it('keeps the old list when a new pick breaks the limits', () => {
    const { flow } = makeFlow();
    flow.addFiles([file('a.csv')]);
    flow.addFiles([file('bad.txt')]);
    expect(flow.state.files.map((f) => f.name)).toEqual(['a.csv']);
    expect(flow.state.fileError).toBe(COPY.fileTypeWrong);
  });

  it('does not add the same file twice', () => {
    const { flow } = makeFlow();
    flow.addFiles([file('a.csv')]);
    flow.addFiles([file('a.csv')]);
    expect(flow.state.files).toHaveLength(1);
  });

  it('uploads with the default account, saves the batch id, and moves to parsed', async () => {
    const { flow, f, fns } = makeFlow();
    flow.addFiles([file('a.csv'), file('b.ofx')]);
    flow.setDefaultAccount('acc-1');
    await flow.readStatements();
    expect(fns.createBatch).toHaveBeenCalledWith(expect.any(Array), 'acc-1');
    expect(flow.state.stage).toBe('parsed');
    expect(flow.state.batchId).toBe('b1');
    expect(flow.state.rowCount).toBe(6);
    expect(f.sess.store.get(SESSION_KEY)).toBe('b1');
  });

  it('creates the new account first, then uploads with its id', async () => {
    const { flow, calls } = makeFlow();
    flow.addFiles([file('a.csv')]);
    flow.setNewAccount({ name: '  Visa  ', type: 'credit_card' });
    await flow.readStatements();
    expect(calls.slice(0, 2)).toEqual(['createAccount:Visa', 'createBatch']);
    expect(flow.state.accountsMade).toBe(1);
    expect(flow.state.defaultAccountId).toBe('new-acc');
  });

  it('refuses a blank new account name', async () => {
    const { flow, fns } = makeFlow();
    flow.addFiles([file('a.csv')]);
    flow.setNewAccount({ name: '   ', type: 'chequing' });
    await flow.readStatements();
    expect(flow.state.fileError).toBe(COPY.accountNameNeeded);
    expect(fns.createBatch).not.toHaveBeenCalled();
    expect(fns.createAccount).not.toHaveBeenCalled();
  });

  it('shows a network failure as the plain server-down message and can retry', async () => {
    const { flow, fns } = makeFlow();
    fns.createBatch.mockRejectedValueOnce(new NetworkError());
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    expect(flow.state.stage).toBe('error');
    expect(flow.state.error).toBe('The server is not reachable.');
    await flow.retry();
    expect(flow.state.stage).toBe('parsed');
  });
});

describe('step 3 and 4: sort and review', () => {
  it('loads every row page by page and lands in review', async () => {
    const many = Array.from({ length: 450 }, (_, i) => row(i + 1));
    const { flow, fns } = makeFlow({ rows: many });
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    expect(flow.state.stage).toBe('review');
    expect(flow.state.rows).toHaveLength(450);
    expect(fns.getRows.mock.calls.map((c) => c[1].offset)).toEqual([0, 200, 400]);
  });

  it('sets the batch to ready and shows the AI cap note when the server says the cap was hit', async () => {
    const { flow, fns } = makeFlow();
    fns.categorize.mockImplementationOnce(async (_id: string, h: CategorizeHandlers) => {
      h.onDone?.({ ready: 1, needs_review: 2, ai: { input_tokens: 1, output_tokens: 1 }, cap_reached: true });
    });
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    expect(flow.state.batchStatus).toBe('ready');
    expect(flow.state.sortNotice).toBe(COPY.aiCapReached);
  });

  it('a server error inside the stream goes to error with its message, and retry sorts again', async () => {
    const { flow, fns } = makeFlow();
    fns.categorize.mockImplementationOnce(async (_id: string, h: CategorizeHandlers) => {
      h.onError?.({ code: 'provider_error', message: 'The AI step failed. Rules were kept.' });
    });
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    expect(flow.state.stage).toBe('error');
    expect(flow.state.error).toBe('The AI step failed. Rules were kept.');
    expect(flow.state.batchStatus).toBe('parsed');
    await flow.retry();
    expect(flow.state.stage).toBe('review');
    expect(fns.categorize).toHaveBeenCalledTimes(2);
  });

  it('records AI tokens from the batch so the step can show used of cap', async () => {
    const { flow } = makeFlow({ batchInfo: { ai: { input_tokens: 50, output_tokens: 0, cap_tokens: 400000, cap_reached: false } } });
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    expect(flow.state.aiCap).toBe(400000);
  });

  it('cancelSort during sorting stops the stream and deletes the batch', async () => {
    const { flow, fns } = makeFlow();
    // A stream that only ends when the signal aborts, like a real request.
    fns.categorize.mockImplementationOnce(
      (_id: string, h: CategorizeHandlers) =>
        new Promise<void>((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          if (h.signal?.aborted) abort();
          h.signal?.addEventListener('abort', abort);
        }),
    );
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    const running = flow.sort();
    await flow.cancelSort();
    await running;
    expect(fns.deleteBatch).toHaveBeenCalledWith('b1');
    expect(flow.state.stage).toBe('idle');
    expect(flow.state.batchId).toBeNull();
    expect(flow.state.error).toBeNull();
  });

  it('cancel answered with 409 shows the still-busy message and can retry', async () => {
    const { flow, fns } = makeFlow();
    fns.deleteBatch.mockRejectedValueOnce(new ApiError(409, 'conflict', 'busy'));
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.cancelSort();
    expect(flow.state.stage).toBe('error');
    expect(flow.state.error).toBe(COPY.sortStillBusy);
    await flow.retry();
    expect(flow.state.stage).toBe('idle');
  });

  it('approveReady sends only ready rows, never duplicates or rows that need a look', async () => {
    const rows = [
      row(1), // ready (rule)
      row(2, { is_duplicate: true }), // duplicate
      row(3, { decided_by: 'none', proposal: { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0 } }), // undecided
      row(4, { decided_by: 'ai', proposal: { type: 'expense', category_id: 'c2', tags: [], flags: [], confidence: 0.3 } }), // low confidence
      row(5, { decided_by: 'ai', proposal: { type: 'expense', category_id: 'c2', tags: [], flags: [], confidence: 0.9 } }), // ready (ai, confident)
    ];
    const { flow, fns } = makeFlow({ rows });
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    const n = await flow.approveReady();
    expect(n).toBe(2);
    expect(fns.approve.mock.calls[0]?.[1]).toEqual({ row_ids: ['r1', 'r5'] });
    expect(flow.state.rows.find((r) => r.id === 'r1')?.status).toBe('approved');
    expect(flow.state.rows.find((r) => r.id === 'r2')?.status).toBe('pending');
  });

  it('a failed row save shows an inline message and does not change the row', async () => {
    const { flow, fns } = makeFlow();
    fns.patchRow.mockRejectedValueOnce(new ApiError(400, 'invalid_input', 'category_id is not a category.'));
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    await flow.sort();
    const ok = await flow.patchRow('r1', { category_id: 'nope' });
    expect(ok).toBe(false);
    // Behaviour change (bug 10): field names never reach the user. The raw server text is mapped to plain words.
    expect(flow.state.rowError).toBe(COPY.pickCategoryAgain);
    expect(flow.state.stage).toBe('review');
  });

  it('a new filter starts at the first 200 rows', async () => {
    const { flow } = makeFlow();
    flow.setFilter('all');
    expect(flow.state.filter).toBe('all');
    expect(flow.state.shown).toBe(200);
  });
});

describe('step 5 and 6: confirm and commit', () => {
  async function toReview(rows?: ImportRow[]) {
    const made = makeFlow({ rows });
    made.flow.addFiles([file('a.csv')]);
    made.flow.setDefaultAccount('acc-1');
    await made.flow.readStatements();
    await made.flow.sort();
    return made;
  }

  it('will not open the confirm step while rows still need a look', async () => {
    const { flow } = await toReview([row(1, { decided_by: 'none', proposal: { type: 'expense', category_id: null, tags: [], flags: [], confidence: 0 } })]);
    expect(flow.openConfirm()).toBe(false);
    expect(flow.state.commitError).toBe(COPY.stillNeedLook(1));
    expect(flow.state.filter).toBe('needs');
    expect(flow.state.confirmOpen).toBe(false);
  });

  it('commits, then syncs, then reloads stores, in that order, and shows done', async () => {
    const { flow, calls, fns } = await toReview();
    await flow.approveReady();
    expect(flow.openConfirm()).toBe(true);
    await flow.commit();
    expect(calls.slice(-3)).toEqual(['commit', 'syncNow', 'reloadStores']);
    expect(fns.commit).toHaveBeenCalledWith('b1', {});
    expect(flow.state.stage).toBe('done');
    expect(flow.state.result?.committed).toBe(2);
    expect(flow.state.syncNotice).toBeNull();
    expect(flow.state.batchId).toBe('b1'); // kept for the summary; the saved id is forgotten
    expect(flow.state.stage === 'done' && !flow.hasUnfinishedWork).toBe(true);
  });

  it('forgets the saved batch id once the commit succeeds', async () => {
    const { flow, f } = await toReview();
    await flow.approveReady();
    flow.openConfirm();
    await flow.commit();
    expect(f.sess.store.has(SESSION_KEY)).toBe(false);
  });

  it('says rows will show after the next sync when the server is offline', async () => {
    const made = makeFlow({ sync: 'offline' });
    made.flow.addFiles([file('a.csv')]);
    made.flow.setDefaultAccount('acc-1');
    await made.flow.readStatements();
    await made.flow.sort();
    await made.flow.approveReady();
    made.flow.openConfirm();
    await made.flow.commit();
    expect(made.flow.state.stage).toBe('done');
    expect(made.flow.state.syncNotice).toBe(COPY.doneSyncPending);
  });

  it('a 409 from the server goes back to review, filtered to rows that need a look', async () => {
    const { flow, fns } = await toReview();
    await flow.approveReady();
    flow.openConfirm();
    fns.commit.mockRejectedValueOnce(new ApiError(409, 'conflict', '1 row(s) are still pending. Approve or skip them first.'));
    await flow.commit();
    expect(flow.state.stage).toBe('review');
    expect(flow.state.filter).toBe('needs');
    // Nothing pending on this side, so the server's own words are shown.
    expect(flow.state.commitError).toBe('1 row(s) are still pending. Approve or skip them first.');
    expect(fns.reloadStores).not.toHaveBeenCalled();
  });

  it('a 409 with nothing pending shows the server message, not a made-up count', async () => {
    const { flow, fns } = await toReview();
    await flow.approveReady();
    flow.openConfirm();
    fns.commit.mockRejectedValueOnce(new ApiError(409, 'conflict', 'Some approved rows have no account. Pick a default account or create the account.'));
    await flow.commit();
    expect(flow.state.stage).toBe('review');
    expect(flow.state.commitError).toBe('Some approved rows have no account. Pick a default account or create the account.');
  });

  it('a network failure during commit shows the server-down message and retry runs the commit again', async () => {
    const { flow, fns } = await toReview();
    await flow.approveReady();
    flow.openConfirm();
    fns.commit.mockRejectedValueOnce(new NetworkError());
    await flow.commit();
    expect(flow.state.stage).toBe('error');
    expect(flow.state.error).toBe('The server is not reachable.');
    await flow.retry();
    expect(flow.state.stage).toBe('done');
    expect(fns.commit).toHaveBeenCalledTimes(2);
  });

  it('import more resets the page but keeps the AI flag', async () => {
    const { flow } = await toReview();
    await flow.approveReady();
    flow.openConfirm();
    await flow.commit();
    flow.importMore();
    expect(flow.state.stage).toBe('idle');
    expect(flow.state.batchId).toBeNull();
    expect(flow.state.rows).toEqual([]);
    expect(flow.state.aiOn).toBe(false);
  });
});

describe('resume and start over', () => {
  it('offers to continue a saved batch that is not finished', async () => {
    const { flow } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' }, batchInfo: { status: 'ready', row_count: 7 } });
    await flow.checkResume();
    expect(flow.state.resumable).toEqual({ batchId: 'b1', rowCount: 7 });
    expect(flow.state.stage).toBe('idle');
  });

  it('forgets a saved batch that is already committed or cancelled', async () => {
    const { flow, f } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' }, batchInfo: { status: 'committed' } });
    await flow.checkResume();
    expect(flow.state.resumable).toBeNull();
    expect(f.sess.store.has(SESSION_KEY)).toBe(false);
  });

  it('forgets a saved batch the server no longer has (404)', async () => {
    const { flow, fns, f } = makeFlow({ sessionInit: { [SESSION_KEY]: 'gone' } });
    fns.getBatch.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such import batch.'));
    await flow.checkResume();
    expect(flow.state.resumable).toBeNull();
    expect(f.sess.store.has(SESSION_KEY)).toBe(false);
  });

  it('continue on a sorted batch goes straight to review', async () => {
    const { flow } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' }, batchInfo: { status: 'ready', row_count: 3 } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.stage).toBe('review');
    expect(flow.state.rows).toHaveLength(3);
  });

  it('continue on an unsorted batch goes to the sort step', async () => {
    const { flow } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' }, batchInfo: { status: 'parsed' } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.stage).toBe('parsed');
    expect(flow.state.batchId).toBe('b1');
  });

  it('start over deletes the batch on the server and resets the page', async () => {
    const { flow, fns, f } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' }, batchInfo: { status: 'ready', row_count: 3 } });
    await flow.checkResume();
    await flow.startOver();
    expect(fns.deleteBatch).toHaveBeenCalledWith('b1');
    expect(flow.state.stage).toBe('idle');
    expect(flow.state.resumable).toBeNull();
    expect(f.sess.store.has(SESSION_KEY)).toBe(false);
  });

  it('start over treats an already-missing batch (404) as done', async () => {
    const { flow, fns } = makeFlow({ sessionInit: { [SESSION_KEY]: 'b1' } });
    await flow.checkResume();
    fns.deleteBatch.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such import batch.'));
    await flow.startOver();
    expect(flow.state.stage).toBe('idle');
  });
});

describe('AI on or off', () => {
  it('is on only when a key is saved and usable', async () => {
    const on = makeFlow();
    await on.flow.refreshAi();
    expect(on.flow.state.aiOn).toBe(true);

    const off = makeFlow();
    off.fns.getServerState.mockResolvedValueOnce({
      auth_required: false,
      llm: { configured: true, provider: null, model: null, key_last4: null, usable: false },
      sample_active: false,
    });
    await off.flow.refreshAi();
    expect(off.flow.state.aiOn).toBe(false);
  });

  it('is off when the state call fails', async () => {
    const { flow, fns } = makeFlow();
    fns.getServerState.mockRejectedValueOnce(new NetworkError());
    await flow.refreshAi();
    expect(flow.state.aiOn).toBe(false);
  });
});

describe('leaving the page', () => {
  it('warns only while a batch is open and not finished', async () => {
    const { flow } = makeFlow();
    expect(flow.hasUnfinishedWork).toBe(false);
    flow.addFiles([file('a.csv')]);
    await flow.readStatements();
    expect(flow.hasUnfinishedWork).toBe(true);
  });
});
