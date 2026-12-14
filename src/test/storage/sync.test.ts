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
    pull: vi.fn(async (): Promise<PullPage> => ({ changes: remote, next_cursor: null, server_rev: 1 })),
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
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
      await repo.delete(gone.id); // local soft delete at 2026-01-02, queued in the outbox, still unsynced
    } finally {
      vi.useRealTimers();
    }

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

describe('sync merge is plain last-write-wins by updated_at', () => {
  /** Runs fn with the clock fixed to `iso`. Only Date is faked, so IndexedDB still works. */
  async function atTime<T>(iso: string, fn: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(iso));
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  }

  /** A row synced at 09:00, then a local soft delete at 10:30 (unsynced, in the outbox). */
  async function localDeleteAt1030(): Promise<{ repo: IdbRepository<Account>; id: string }> {
    const repo = new IdbRepository<Account>('accounts');
    const row = account({ name: 'Kept name', updated_at: '2026-01-01T09:00:00.000Z' });
    await repo.applyRemote(row);
    await atTime('2026-01-01T10:30:00.000Z', () => repo.delete(row.id));
    return { repo, id: row.id };
  }

  /** A live remote row with the given updated_at. */
  function remoteAlive(id: string, updatedAt: string): Change {
    return {
      entity: 'accounts',
      id,
      operation: 'upsert',
      updated_at: updatedAt,
      data: { ...account({ name: 'Remote name', updated_at: updatedAt }), id, deleted_at: null }
    };
  }

  it('local delete 10:30 beats older remote row 10:20, even with lastSynced 10:00: no resurrect, no conflict, delete stays queued', async () => {
    await resetSync('2026-01-01T10:00:00.000Z');
    const { repo, id } = await localDeleteAt1030();
    const client = mockClient([remoteAlive(id, '2026-01-01T10:20:00.000Z')], 'invalid');
    const onConflict = vi.fn();

    const result = await syncNow(onConflict, client);

    const after = await repo.getRaw(id);
    expect(after?.deleted_at).toBeTruthy();
    expect(after?.name).toBe('Kept name');
    expect(result.conflicts).toEqual([]);
    expect(onConflict).not.toHaveBeenCalled();
    expect(client.pushed).toEqual([expect.objectContaining({ entity: 'accounts', id, operation: 'delete' })]);
    // The mock rejects the push, so the delete must still be in the outbox with one retry.
    expect(await getOutbox()).toEqual([expect.objectContaining({ operation: 'delete', retries: 1 })]);
  });

  it('remote row 10:40 is newer than local delete 10:30: remote wins (undelete), conflict reported', async () => {
    await resetSync('2026-01-01T10:00:00.000Z');
    const { repo, id } = await localDeleteAt1030();
    const onConflict = vi.fn();

    const result = await syncNow(onConflict, mockClient([remoteAlive(id, '2026-01-01T10:40:00.000Z')]));

    expect(result.conflicts).toEqual([{ entity: 'accounts', id, kept: 'remote' }]);
    expect(onConflict).toHaveBeenCalledWith({ entity: 'accounts', id, kept: 'remote' });
    const after = await repo.getRaw(id);
    expect(after?.deleted_at).toBeNull();
    expect(after?.name).toBe('Remote name');
  });

  it('first sync: local delete 10:30 stays deleted over remote row 10:20 (old EPOCH cursor must not resurrect it)', async () => {
    await setSetting(LAST_SYNC_KEY, EPOCH); // same state as a browser that never synced
    await setSetting(FIRST_PUSH_KEY, ''); // first run: the local database is not queued yet
    const { repo, id } = await localDeleteAt1030();
    const client = mockClient([remoteAlive(id, '2026-01-01T10:20:00.000Z')]);

    await syncNow(undefined, client);

    const after = await repo.getRaw(id);
    expect(after?.deleted_at).toBeTruthy();
    expect(after?.name).toBe('Kept name');
    const mine = client.pushed.filter((c) => c.id === id);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((c) => c.operation === 'delete')).toBe(true);
  });

  it('edit made after its push survives the echo of the older pushed version; its outbox entry stays', async () => {
    await resetSync('2026-01-01T09:00:00.000Z');
    const repo = new IdbRepository<Account>('accounts');
    const row = account({ name: 'v1', updated_at: '2026-01-01T10:00:00.000Z' });
    await repo.upsert(row);
    const firstPush = mockClient([], 'applied');
    await syncNow(undefined, firstPush); // v1 is pushed and leaves the outbox
    const v1 = firstPush.pushed.find((c) => c.id === row.id);
    if (!v1) throw new Error('v1 was not pushed');
    expect(await getOutbox()).toHaveLength(0);

    await repo.upsert({ ...row, name: 'v2', updated_at: '2026-01-01T10:05:00.000Z' }); // edit after the push
    // The next pull brings back the echo of v1 before v2 is pushed. The mock rejects v2.
    const client = mockClient([v1], 'invalid');
    const onConflict = vi.fn();

    const result = await syncNow(onConflict, client);

    expect((await repo.getRaw(row.id))?.name).toBe('v2');
    expect(result.conflicts).toEqual([]);
    expect(onConflict).not.toHaveBeenCalled();
    const left = await getOutbox();
    expect(left).toEqual([expect.objectContaining({ operation: 'upsert', retries: 1 })]);
    expect(left[0]?.payload).toEqual(expect.objectContaining({ name: 'v2' }));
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
