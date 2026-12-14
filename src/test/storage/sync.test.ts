// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IdbRepository, setSetting, getOutbox, markOutboxSynced } from '$lib/storage/indexeddb';
import { FIRST_PUSH_KEY, LAST_SYNC_KEY, syncNow, type PullPage, type PushPage, type SyncClient } from '$lib/storage/sync';
import type { Change } from '$lib/storage/repository';
import type { Account } from '$lib/domain/types';
import { account } from '../domain/fixtures';

const EPOCH = new Date(0).toISOString();
const SERVER_TIME = '2030-01-01T00:00:00.000Z';

/** Clears the outbox and sets up a state where only the pushes in each test matter. */
async function resetSync(lastSynced = EPOCH): Promise<void> {
  await markOutboxSynced((await getOutbox()).map((e) => e.id));
  await setSetting(LAST_SYNC_KEY, lastSynced);
  await setSetting(FIRST_PUSH_KEY, '1'); // these tests do not queue the whole local database
}

/** Mock server: returns the given remote changes on pull, and a fixed status for every push. */
function mockClient(remote: Change[] = [], status: 'applied' | 'skipped' | 'invalid' = 'skipped') {
  const pushed: Change[] = [];
  const client: SyncClient & { pushed: Change[] } = {
    pushed,
    pull: vi.fn(async (): Promise<PullPage> => ({ changes: remote, next_cursor: null, server_time: SERVER_TIME })),
    push: vi.fn(async (_deviceId: string, changes: Change[]): Promise<PushPage> => {
      pushed.push(...changes);
      return {
        results: changes.map((c) => ({ entity: c.entity, id: c.id, status, reason: 'Bad value.' })),
        server_time: SERVER_TIME
      };
    })
  };
  return client;
}

describe('sync pull merge is last-write-wins (mock server)', () => {
  it('applies a newer remote row, keeps a local row on a tie, ignores an older remote row', async () => {
    await resetSync();
    const repo = new IdbRepository<Account>('accounts');
    const newer = account({ name: 'Old name', updated_at: '2026-01-01T00:00:00.000Z' });
    const tie = account({ name: 'Local tie', updated_at: '2026-01-01T00:00:00.000Z' });
    const older = account({ name: 'Local newer', updated_at: '2026-06-01T00:00:00.000Z' });
    await repo.applyRemote(newer);
    await repo.applyRemote(tie);
    await repo.applyRemote(older);

    const remote: Change[] = [
      { entity: 'accounts', id: newer.id, operation: 'upsert', updated_at: '2026-03-01T00:00:00.000Z', data: { ...newer, name: 'Remote newer', updated_at: '2026-03-01T00:00:00.000Z' } },
      { entity: 'accounts', id: tie.id, operation: 'upsert', updated_at: tie.updated_at, data: { ...tie, name: 'Remote tie' } },
      { entity: 'accounts', id: older.id, operation: 'upsert', updated_at: '2026-02-01T00:00:00.000Z', data: { ...older, name: 'Remote older', updated_at: '2026-02-01T00:00:00.000Z' } }
    ];

    const result = await syncNow(undefined, mockClient(remote));
    expect(result.outcome).toBe('synced');
    expect((await repo.getRaw(newer.id))?.name).toBe('Remote newer');
    expect((await repo.getRaw(tie.id))?.name).toBe('Local tie');
    expect((await repo.getRaw(older.id))?.name).toBe('Local newer');
    expect(result.pulled).toBe(1);
  });

  it('remote update beats a local soft delete, and the conflict is reported', async () => {
    await resetSync('2026-01-01T00:00:00.000Z');
    const repo = new IdbRepository<Account>('accounts');
    const gone = account({ name: 'Deleted here', updated_at: '2026-01-02T00:00:00.000Z' });
    await repo.applyRemote(gone);
    await repo.delete(gone.id); // local soft delete, queued in the outbox
    await markOutboxSynced((await getOutbox()).map((e) => e.id));

    const remoteUpdate: Change = {
      entity: 'accounts',
      id: gone.id,
      operation: 'upsert',
      updated_at: '2026-02-01T00:00:00.000Z',
      data: { ...gone, name: 'Edited elsewhere', deleted_at: null, updated_at: '2026-02-01T00:00:00.000Z' }
    };
    const onConflict = vi.fn();
    const result = await syncNow(onConflict, mockClient([remoteUpdate]));

    expect(result.conflicts).toEqual([{ entity: 'accounts', id: gone.id, kept: 'remote' }]);
    expect(onConflict).toHaveBeenCalledWith({ entity: 'accounts', id: gone.id, kept: 'remote' });
    const after = await repo.getRaw(gone.id);
    expect(after?.deleted_at).toBeNull();
    expect(after?.name).toBe('Edited elsewhere');
  });
});

describe('sync push sends the outbox', () => {
  it('sends a queued change, marks it synced, and keeps it when the server rejects it', async () => {
    await resetSync();
    const repo = new IdbRepository<Account>('accounts');
    const a = account({ name: 'Checking', balance: 100_000 });
    await repo.upsert(a); // queues an outbox entry

    const applied = mockClient([], 'applied');
    const result = await syncNow(undefined, applied);
    expect(applied.pushed).toEqual([expect.objectContaining({ entity: 'accounts', id: a.id, operation: 'upsert' })]);
    expect(result.pushed).toBe(1);
    expect(await getOutbox()).toHaveLength(0);

    // A rejected change stays in the outbox with one more retry.
    await repo.upsert({ ...a, balance: 5 });
    const rejected = mockClient([], 'invalid');
    const second = await syncNow(undefined, rejected);
    expect(second.pushed).toBe(0);
    const left = await getOutbox();
    expect(left).toHaveLength(1);
    expect(left[0]?.retries).toBe(1);
  });
});
