// Svelte wrapper for the statement import wizard. The logic lives in import-flow.ts (testable).
import * as client from '$lib/api/import-client';
import { flushOutbox, syncNow } from '$lib/storage/sync';
import type { AccountType } from '$lib/domain/types';
import { accountsStore } from './accounts.svelte';
import { sampleStore } from './sample.svelte';
import { ImportFlow, createBatchAfterFlush, type FlowState } from './import-flow';

const flow = new ImportFlow({
  api: {
    // Send queued changes (a new account) before the batch, so the server knows the account.
    createBatch: (files, defaultAccountId) =>
      createBatchAfterFlush(
        () => flushOutbox(),
        () => client.createBatch(files, defaultAccountId)
      ),
    getBatch: (id) => client.getBatch(id),
    setBatchAccount: (id, accountId) => client.setBatchAccount(id, accountId),
    categorize: (id, handlers) => client.categorize(id, handlers),
    getRows: (id, query) => client.getRows(id, query),
    patchRow: (rowId, patch) => client.patchRow(rowId, patch),
    approve: (id, body) => client.approve(id, body),
    commit: (id, body) => client.commit(id, body),
    deleteBatch: (id) => client.deleteBatch(id),
    getServerState: () => client.getServerState(),
  },
  syncNow: () => syncNow(),
  // Same reload the sample data uses: every store that shows transactions, accounts, categories or rules.
  reloadStores: () => sampleStore.reloadAll(),
  createAccount: async ({ name, type }) => {
    const account = await accountsStore.add({ name, type: type as AccountType, balance: 0 });
    // The server only accepts an account that it already has. Push it now.
    const sync = await syncNow();
    if (sync.outcome !== 'synced') {
      throw new Error('The new account could not be saved on the server. Check that the server is running.');
    }
    return account.id;
  },
  session: typeof sessionStorage !== 'undefined' ? sessionStorage : null,
});

function createImportStore() {
  // $state.raw: the flow replaces its state object on every change, so no deep proxy is needed.
  let snap = $state.raw<FlowState>(flow.state);
  flow.subscribe((s) => {
    snap = s;
  });

  return {
    get s(): FlowState {
      return snap;
    },
    flow,
  };
}

export const importStore = createImportStore();
