// @vitest-environment node
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdbRepository, setSetting, getOutbox, markOutboxSynced } from '$lib/storage/indexeddb';
import { FIRST_PUSH_KEY, LAST_REV_KEY, flushOutbox, getRejectedChanges, syncNow, type PullPage, type PushPage, type SyncClient } from '$lib/storage/sync';
import { NetworkError } from '$lib/storage/api';
import { configureAutoSync, getLastAutoSyncError, getLastAutoSyncResult, settleAutoSync } from '$lib/storage/auto-sync';
import { SAMPLE_FLAG } from '$lib/sample/sample-data';
import type { Change } from '$lib/storage/repository';
import type { Account } from '$lib/domain/types';
import { account } from '../domain/fixtures';

const DELAY_MS = 300;
const SERVER_TIME = '2030-01-01T00:00:00.000Z';

/** Clears the outbox and the first-run flags, so only the writes in each test are sent. */
async function reset(): Promise<void> {
  await markOutboxSynced((await getOutbox()).map((e) => e.id));
  await setSetting(FIRST_PUSH_KEY, '1');
  await setSetting(LAST_REV_KEY, '0');
  await setSetting(SAMPLE_FLAG, 'false');
}

/** Mock server: empty pulls; every pushed change gets `status`. Counts calls. */
function mockServer(status: 'applied' | 'invalid' = 'applied', reason = 'Bad value.') {
  const pushed: Change[] = [];
  const server = {
    pushCalls: 0,
    pullCalls: 0,
    pushed,
    pull: vi.fn(async (): Promise<PullPage> => {
      server.pullCalls++;
      return { changes: [], next_cursor: null, server_rev: 0 };
    }),
    push: vi.fn(async (_device: string, changes: Change[]): Promise<PushPage> => {
      server.pushCalls++;
      pushed.push(...changes);
      return {
        results: changes.map((c) => ({ entity: c.entity, id: c.id, status, reason: status === 'invalid' ? reason : undefined })),
        server_time: SERVER_TIME
      };
    })
  };
  return server;
}

function asClient(server: ReturnType<typeof mockServer>): SyncClient {
  return server as unknown as SyncClient;
}

/** A local account write, the same call the Accounts store makes. */
function write(i: number): Promise<void> {
  return new IdbRepository<Account>('accounts').upsert(account({ name: `Write ${i}` }));
}

beforeEach(async () => {
  await reset();
  configureAutoSync({ enabled: true, delayMs: DELAY_MS, client: undefined });
});

describe('automatic sync after local writes', () => {
  it('50 quick writes make at most 2 pushes (debounced, one run)', async () => {
    const server = mockServer();
    configureAutoSync({ client: asClient(server) });

    for (let i = 0; i < 50; i++) await write(i);
    await vi.waitFor(() => expect(server.pushCalls).toBeGreaterThan(0), { timeout: 5000 });
    await settleAutoSync();
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS * 2));

    expect(server.pushCalls).toBeLessThanOrEqual(2);
    expect(server.pushCalls).toBeGreaterThanOrEqual(1);
    expect(server.pushed.length).toBeGreaterThanOrEqual(50);
    expect(await getOutbox()).toHaveLength(0);
  });

  it('does not loop: after the push is done, no more calls happen on their own', async () => {
    const server = mockServer();
    configureAutoSync({ client: asClient(server) });

    await write(1);
    await vi.waitFor(() => expect(server.pushCalls).toBe(1), { timeout: 5000 });
    await settleAutoSync();
    const pulls = server.pullCalls;
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS * 3));

    expect(server.pushCalls).toBe(1);
    expect(server.pullCalls).toBe(pulls);
  });

  it('sample data loaded: a write sends nothing', async () => {
    const server = mockServer();
    configureAutoSync({ client: asClient(server) });
    await setSetting(SAMPLE_FLAG, 'true');

    await write(1);
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS * 3));
    await settleAutoSync();

    expect(server.pushCalls).toBe(0);
    expect(server.pullCalls).toBe(0);
    expect(getLastAutoSyncResult()?.outcome).toBe('sample');
  });

  it('server not reachable: no error is thrown, the result is offline, and the write stays queued', async () => {
    const offline = {
      pull: vi.fn(async () => {
        throw new NetworkError();
      }),
      push: vi.fn(async () => {
        throw new NetworkError();
      })
    } as unknown as SyncClient;
    configureAutoSync({ client: offline });

    await write(1);
    await vi.waitFor(() => expect(getLastAutoSyncResult()?.outcome).toBe('offline'), { timeout: 5000 });
    await settleAutoSync();

    expect(getLastAutoSyncError()).toBeNull();
    expect(await getOutbox()).toHaveLength(1);
  });
});

describe('flushOutbox: push only', () => {
  it('sends the queued account without pulling first', async () => {
    const server = mockServer();
    await write(7);

    const result = await flushOutbox(asClient(server));

    expect(result.outcome).toBe('synced');
    expect(result.pushed).toBe(1);
    expect(server.pullCalls).toBe(0);
    expect(server.pushed.map((c) => c.entity)).toEqual(['accounts']);
    expect(await getOutbox()).toHaveLength(0);
  });

  it('offline: returns outcome offline and keeps the outbox', async () => {
    const offline = {
      pull: vi.fn(),
      push: vi.fn(async () => {
        throw new NetworkError();
      })
    } as unknown as SyncClient;
    await write(8);

    expect((await flushOutbox(offline)).outcome).toBe('offline');
    expect(await getOutbox()).toHaveLength(1);
  });

  it('sample data loaded: sends nothing', async () => {
    const server = mockServer();
    await write(9);
    await setSetting(SAMPLE_FLAG, 'true');

    expect((await flushOutbox(asClient(server))).outcome).toBe('sample');
    expect(server.pushCalls).toBe(0);
  });
});

describe('refused changes are visible', () => {
  it('an invalid change is reported with the server reason, kept for retry, and listed for the Server tab', async () => {
    const server = mockServer('invalid', 'name: Required.');
    await write(10);

    const result = await syncNow(undefined, asClient(server));

    expect(result.rejected).toEqual([expect.objectContaining({ entity: 'accounts', reason: 'name: Required.' })]);
    expect(result.dropped).toEqual([]);
    const waiting = await getRejectedChanges();
    expect(waiting).toEqual([expect.objectContaining({ entity: 'accounts', reason: 'name: Required.', retries: 1 })]);
    expect(await getOutbox()).toHaveLength(1);
  });

  it('after 5 refused tries the change is dropped and reported as dropped, with its reason', async () => {
    const server = mockServer('invalid', 'name: Required.');
    await write(11);

    let last = await syncNow(undefined, asClient(server));
    for (let i = 0; i < 4; i++) last = await syncNow(undefined, asClient(server));

    expect(last.dropped).toEqual([expect.objectContaining({ entity: 'accounts', reason: 'name: Required.' })]);
    expect(await getOutbox()).toHaveLength(0);
    expect(await getRejectedChanges()).toEqual([]);
  });
});
