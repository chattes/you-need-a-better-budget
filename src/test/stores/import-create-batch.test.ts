// @vitest-environment node
// The import store sends queued changes before it creates a batch. A new account must reach the server first.
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBatchAfterFlush } from '$lib/stores/import-flow';
import { IdbRepository, setSetting, getOutbox, markOutboxSynced } from '$lib/storage/indexeddb';
import { FIRST_PUSH_KEY, LAST_SYNC_KEY, flushOutbox, type PushPage, type SyncClient } from '$lib/storage/sync';
import { NetworkError } from '$lib/storage/api';
import type { Change } from '$lib/storage/repository';
import type { Account } from '$lib/domain/types';
import { account } from '../domain/fixtures';

const EPOCH = new Date(0).toISOString();

beforeEach(async () => {
  await markOutboxSynced((await getOutbox()).map((e) => e.id));
  await setSetting(LAST_SYNC_KEY, EPOCH);
  await setSetting(FIRST_PUSH_KEY, '1');
});

/** Fake server for the push only. Records the order of calls in `log`. */
function pushClient(log: string[], pushError?: Error): SyncClient {
  return {
    pull: vi.fn(async () => ({ changes: [], next_cursor: null, server_rev: 1 })),
    push: vi.fn(async (_deviceId: string, changes: Change[]): Promise<PushPage> => {
      log.push('push');
      if (pushError) throw pushError;
      return {
        results: changes.map((c: Change) => ({ entity: c.entity, id: c.id, status: 'applied' as const })),
        server_time: '2030-01-01T00:00:00.000Z',
      };
    }),
  };
}

describe('import: a new account reaches the server before the batch is created', () => {
  it('account in the outbox: flush (push) runs before createBatch, and the outbox is empty after', async () => {
    const log: string[] = [];
    const repo = new IdbRepository<Account>('accounts');
    const household = account({ name: 'Household' });
    await repo.upsert(household);
    expect((await getOutbox()).filter((e) => !e.synced).length).toBeGreaterThan(0);

    const createBatch = vi.fn(async () => {
      log.push('createBatch');
      return { id: 'b1' };
    });
    const client = pushClient(log);

    const batch = await createBatchAfterFlush(() => flushOutbox(client), createBatch);

    expect(batch).toEqual({ id: 'b1' });
    expect(log).toEqual(['push', 'createBatch']);
    expect(createBatch).toHaveBeenCalledTimes(1);
    const pushed = vi.mocked(client.push).mock.calls[0]?.[1] ?? [];
    expect(pushed.map((c) => c.id)).toContain(household.id);
    expect((await getOutbox()).filter((e) => !e.synced)).toEqual([]);
  });

  it('offline: flush reports offline, createBatch still runs', async () => {
    const log: string[] = [];
    const client = pushClient(log, new NetworkError());
    await repoWithAccount();

    const createBatch = vi.fn(async () => {
      log.push('createBatch');
      return { id: 'b2' };
    });

    const batch = await createBatchAfterFlush(() => flushOutbox(client), createBatch);

    expect(batch).toEqual({ id: 'b2' });
    expect(log).toEqual(['push', 'createBatch']);
  });

  it('flush throws a server error: createBatch still runs, so its plain message can show', async () => {
    const log: string[] = [];
    const client = pushClient(log, new Error('server down'));
    await repoWithAccount();

    const createBatch = vi.fn(async () => {
      log.push('createBatch');
      return { id: 'b3' };
    });

    await createBatchAfterFlush(() => flushOutbox(client), createBatch);

    expect(log).toEqual(['push', 'createBatch']);
  });
});

async function repoWithAccount(): Promise<void> {
  await new IdbRepository<Account>('accounts').upsert(account({ name: 'Household' }));
}
