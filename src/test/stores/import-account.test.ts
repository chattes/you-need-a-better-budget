// @vitest-environment node
// Store checks for the one-account rule: a restored batch with a deleted account, the mini form, and the pick-again call.
import { describe, expect, it, vi } from 'vitest';
import type { BatchInfo } from '$lib/api/import-client';
import { COPY } from '$lib/components/import/copy';
import { ImportFlow, SESSION_KEY, type FlowDeps, type ImportApi } from '$lib/stores/import-flow';

function batch(over: Partial<BatchInfo> = {}): BatchInfo {
  return {
    id: 'b1',
    status: 'parsed',
    row_count: 2,
    duplicate_count: 0,
    default_account_id: null,
    ai: { input_tokens: 0, output_tokens: 0, cap_tokens: 400000, cap_reached: false },
    ...over,
  };
}

function makeFlow(opts: { saved?: boolean; batchInfo?: Partial<BatchInfo>; createAccount?: FlowDeps['createAccount'] } = {}) {
  const session = new Map<string, string>(opts.saved ? [[SESSION_KEY, 'b1']] : []);
  const api = {
    createBatch: vi.fn(),
    getBatch: vi.fn(async () => batch(opts.batchInfo)),
    setBatchAccount: vi.fn(async (id: string, accountId: string) => ({ id, default_account_id: accountId })),
    categorize: vi.fn(),
    getRows: vi.fn(),
    patchRow: vi.fn(),
    approve: vi.fn(),
    commit: vi.fn(),
    deleteBatch: vi.fn(),
    getServerState: vi.fn(),
  };
  const createAccount = vi.fn(opts.createAccount ?? (async () => 'acc-new'));
  const deps: FlowDeps = {
    api: api as unknown as ImportApi,
    syncNow: async () => ({ outcome: 'synced' }),
    reloadStores: async () => {},
    createAccount,
    session: {
      getItem: (k) => session.get(k) ?? null,
      setItem: (k, v) => void session.set(k, v),
      removeItem: (k) => void session.delete(k),
    },
  };
  return { flow: new ImportFlow(deps), api, createAccount, session };
}

describe('restored batch whose account was deleted', () => {
  it('Continue restores the saved account id (the page then asks the user to pick again)', async () => {
    const { flow } = makeFlow({ saved: true, batchInfo: { status: 'parsed', default_account_id: 'acc-gone' } });
    await flow.checkResume();
    await flow.continueResume();
    expect(flow.state.defaultAccountId).toBe('acc-gone');
    expect(flow.state.stage).toBe('parsed');
  });

  it('picking a new account sends it to the server for this batch and keeps it', async () => {
    const { flow, api } = makeFlow({ saved: true, batchInfo: { status: 'parsed', default_account_id: 'acc-gone' } });
    await flow.checkResume();
    await flow.continueResume();
    await flow.chooseBatchAccount('acc-b');
    expect(api.setBatchAccount).toHaveBeenCalledWith('b1', 'acc-b');
    expect(flow.state.defaultAccountId).toBe('acc-b');
    expect(flow.state.error).toBeNull();
  });

  it('a refused pick shows a plain message and keeps the old choice', async () => {
    const { flow, api } = makeFlow({ saved: true, batchInfo: { status: 'parsed', default_account_id: 'acc-gone' } });
    await flow.checkResume();
    await flow.continueResume();
    api.setBatchAccount.mockRejectedValueOnce(new Error('That account was not found. Pick another account.'));
    await flow.chooseBatchAccount('acc-b');
    expect(flow.state.error).toBe('That account was not found. Pick another account.');
    expect(flow.state.defaultAccountId).toBe('acc-gone');
  });

  it('before a batch exists, the pick only sets the choice (no server call)', async () => {
    const { flow, api } = makeFlow();
    await flow.chooseBatchAccount('acc-a');
    expect(api.setBatchAccount).not.toHaveBeenCalled();
    expect(flow.state.defaultAccountId).toBe('acc-a');
  });
});

describe('household mini form (no account yet)', () => {
  it('creates the account, selects it and counts it once', async () => {
    const { flow, createAccount } = makeFlow();
    const ok = await flow.createAccountNow({ name: '  Household ', type: 'chequing' });
    expect(ok).toBe(true);
    expect(createAccount).toHaveBeenCalledWith({ name: 'Household', type: 'chequing' });
    expect(flow.state.defaultAccountId).toBe('acc-new');
    expect(flow.state.accountsMade).toBe(1);
    expect(flow.state.busy).toBe(false);
  });

  it('refuses an empty name without creating anything', async () => {
    const { flow, createAccount } = makeFlow();
    expect(await flow.createAccountNow({ name: '   ', type: 'chequing' })).toBe(false);
    expect(createAccount).not.toHaveBeenCalled();
    expect(flow.state.fileError).toBe(COPY.accountNameNeeded);
  });

  it('a failed create shows the message and selects nothing', async () => {
    const { flow } = makeFlow({
      createAccount: async () => {
        throw new Error('The new account could not be saved on the server. Check that the server is running.');
      },
    });
    expect(await flow.createAccountNow({ name: 'Household', type: 'chequing' })).toBe(false);
    expect(flow.state.defaultAccountId).toBeNull();
    expect(flow.state.fileError).toMatch(/could not be saved/);
  });

  it('reading statements after the mini form does not create the account a second time', async () => {
    const { flow, api, createAccount } = makeFlow();
    await flow.createAccountNow({ name: 'Household', type: 'chequing' });
    flow.addFiles([new File(['Date,Description,Amount\n2026-01-05,SHOP,-1.00\n'], 'a.csv', { type: 'text/csv' })]);
    api.createBatch.mockResolvedValueOnce({ id: 'b9', files: [], rows: 0, duplicates: 0 });
    await flow.readStatements();
    expect(createAccount).toHaveBeenCalledTimes(1);
    expect(api.createBatch).toHaveBeenCalledWith(expect.any(Array), 'acc-new');
    expect(flow.state.accountsMade).toBe(1);
  });
});
