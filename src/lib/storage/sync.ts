// Sync engine: pull server changes, last-write-wins merge, push the outbox.
// The server is the shared copy (budget.db). IndexedDB stays the local cache.
import {
  getDb,
  getOutbox,
  getSetting,
  IdbRepository,
  incrementOutboxRetries,
  markOutboxSynced,
  setSetting,
  type EntityName
} from './indexeddb';
import type { Change, OutboxEntry } from './repository';
import { NetworkError } from './api';
import { HttpSyncClient } from './http-sync';
import { isSampleActive } from '$lib/sample/sample-data';
import { getDeviceId } from '$lib/utils/date';

/** Display time of the last successful sync (client clock). Not a pull cursor. */
export const LAST_SYNC_KEY = 'last_synced_at';
/** Server revision this browser has pulled up to. Stored as an integer string. The pull cursor. */
export const LAST_REV_KEY = 'last_server_rev';
/** Set once the first run has queued every local row for the server. */
export const FIRST_PUSH_KEY = 'first_push_queued';
/** A push is dropped after this many rejected tries (plan section 6). */
export const MAX_RETRIES = 5;
const EPOCH = new Date(0).toISOString();
const DEFAULT_REASON = 'The server rejected this change.';

const SYNCABLE: EntityName[] = [
  'accounts',
  'groups',
  'categories',
  'transactions',
  'month_budgets',
  'income_plan',
  'goals',
  'subscriptions',
  'scheduled',
  'rules',
  'tags',
  'payees'
];

export interface PullPage {
  /** Each change carries the server rev it was written at. */
  changes: Array<Change & { rev?: number }>;
  next_cursor: string | null;
  /** Server revision read at the start of the first page. Same value on every page of one pull. */
  server_rev: number;
}

export interface PushResult {
  entity: string | null;
  id: string | null;
  status: 'applied' | 'skipped' | 'invalid';
  reason?: string;
}

export interface PushPage {
  /** Same order as the `changes` that were sent. */
  results: PushResult[];
  server_time: string | null;
}

/** Server client interface. The real one calls /api; tests inject a mock. */
export interface SyncClient {
  /** One page of changes after `sinceRev`. Call again with `next_cursor` until it is null. */
  pull(sinceRev: number, cursor?: string | null): Promise<PullPage>;
  /** Sends every change in order. The client splits big lists into batches. */
  push(deviceId: string, changes: Change[]): Promise<PushPage>;
}

const defaultClient: SyncClient = new HttpSyncClient();

/** 'synced' = ran. 'offline' = server not reachable. 'sample' = sample data is loaded, nothing sent. */
export type SyncOutcome = 'synced' | 'offline' | 'sample';

/** One change the server refused (status 'invalid') in this run. It stays in the outbox and is retried. */
export interface RejectedChange {
  entity: string;
  id: string;
  reason: string;
}

export interface SyncResult {
  outcome: SyncOutcome;
  pulled: number;
  pushed: number;
  conflicts: Array<{ entity: string; id: string; kept: 'local' | 'remote' }>;
  /** Changes the server refused in this run (kept for retry, unless dropped below). */
  rejected: RejectedChange[];
  /** Changes the server rejected too many times. They are removed from the outbox. */
  dropped: RejectedChange[];
}

type Row = { id: string; updated_at: string; deleted_at?: string | null; [key: string]: unknown };

function emptyResult(outcome: SyncOutcome = 'synced'): SyncResult {
  return { outcome, pulled: 0, pushed: 0, conflicts: [], rejected: [], dropped: [] };
}

function isNewer(remote: Row, local: Row | null): boolean {
  if (!local) return true;
  const r = String(remote.updated_at ?? '');
  const l = String(local.updated_at ?? '');
  return r > l; // tie → local wins
}

/** When was the last successful pull? Null before the first sync. */
export async function getLastSyncedAt(): Promise<string | null> {
  const value = await getSetting(LAST_SYNC_KEY);
  return value && value !== EPOCH ? value : null;
}

/** Server revision the next pull starts after. 0 before the first sync. */
export async function getLastRev(): Promise<number> {
  const n = Number((await getSetting(LAST_REV_KEY)) ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** Keys (`entity:id`) of the outbox entries that were not sent yet. */
function unsyncedKeys(outbox: OutboxEntry[]): Set<string> {
  return new Set(outbox.map((entry) => `${entry.entity}:${String(entry.payload.id)}`));
}

/**
 * Applies one server change to IndexedDB with plain last-write-wins (isNewer; tie keeps local).
 * Never queues an outbox entry. A conflict is reported only when the remote row overwrites a
 * local change that was not sent yet (its key is in `unsynced`).
 */
type ConflictListener = (c: SyncResult['conflicts'][number]) => void;

async function mergeChange(
  change: Change,
  unsynced: Set<string>,
  result: SyncResult,
  onConflict?: ConflictListener
): Promise<void> {
  if (!SYNCABLE.includes(change.entity as EntityName)) return;
  const entityName = change.entity as EntityName;
  const row = change.data as Row;
  if (!row?.id) return;

  const repo = new IdbRepository<Row>(entityName);
  const local = await repo.getRaw(row.id);
  if (local && !isNewer(row, local)) return; // local is newer or equal: keep it

  await repo.applyRemote(row);
  result.pulled++;
  if (local && unsynced.has(`${entityName}:${row.id}`)) {
    const conflict = { entity: entityName, id: row.id, kept: 'remote' as const };
    result.conflicts.push(conflict);
    onConflict?.(conflict);
  }
}

/**
 * First run only: queue every local row (deleted ones too) in the outbox, so the
 * data that already exists in this browser reaches the server once.
 * The flag and the queue are written in one transaction.
 */
async function queueFirstPush(): Promise<void> {
  if ((await getSetting(FIRST_PUSH_KEY)) === '1') return;

  const rows: Array<{ entity: EntityName; row: Row }> = [];
  for (const entity of SYNCABLE) {
    for (const row of await new IdbRepository<Row>(entity).getSince(EPOCH)) rows.push({ entity, row });
  }

  const db = await getDb();
  const tx = db.transaction(['outbox', 'settings'], 'readwrite');
  const now = new Date().toISOString();
  for (const { entity, row } of rows) {
    const entry: OutboxEntry = {
      id: crypto.randomUUID(),
      entity,
      operation: row.deleted_at ? 'delete' : 'upsert',
      payload: row,
      created_at: now,
      retries: 0,
      synced: false
    };
    await tx.objectStore('outbox').put(entry);
  }
  await tx.objectStore('settings').put({ key: FIRST_PUSH_KEY, value: '1', updated_at: now });
  await tx.done;
}

/**
 * Sends the outbox in order and records each answer. Applied or skipped entries leave the outbox.
 * An invalid entry stays (with its reason) until MAX_RETRIES, then it is dropped and reported.
 */
async function pushOutbox(client: SyncClient, result: SyncResult): Promise<void> {
  const outbox = await getOutbox();
  if (outbox.length === 0) return;

  const changes: Change[] = outbox.map((entry) => ({
    entity: entry.entity,
    id: String(entry.payload.id),
    operation: entry.operation,
    data: entry.payload,
    updated_at: String(entry.payload.updated_at)
  }));
  const page = await client.push(getDeviceId(), changes);

  const done: string[] = [];
  const retry: Array<{ id: string; reason: string }> = [];
  for (const [index, entry] of outbox.entries()) {
    const outcome = page.results[index];
    if (!outcome) continue;
    if (outcome.status === 'applied' || outcome.status === 'skipped') {
      done.push(entry.id);
      result.pushed++;
      continue;
    }
    const reason = outcome.reason ?? DEFAULT_REASON;
    const rejected: RejectedChange = { entity: entry.entity, id: String(entry.payload.id), reason };
    result.rejected.push(rejected);
    if (entry.retries + 1 >= MAX_RETRIES) {
      done.push(entry.id);
      result.dropped.push(rejected);
    } else {
      retry.push({ id: entry.id, reason });
    }
  }
  await incrementOutboxRetries(retry);
  await markOutboxSynced(done);
}

/**
 * One sync pass: pull and merge, then push the outbox.
 * Never throws for "no server" or "sample data": it returns an outcome instead.
 * Other server errors (ApiError) are thrown so the caller can show the message.
 */
export async function syncNow(
  onConflict?: ConflictListener,
  client: SyncClient = defaultClient
): Promise<SyncResult> {
  const result = emptyResult();
  if (await isSampleActive()) return emptyResult('sample');

  try {
    // Pull every page after the stored rev. The rev only moves once all pages are merged.
    // The first page's server_rev is the new mark: rows written during the pull come back next time.
    // Outbox keys are read before the pull, so a conflict means a local change that was not sent yet.
    const unsynced = unsyncedKeys(await getOutbox());
    const sinceRev = await getLastRev();
    let cursor: string | null = null;
    let nextRev: number | null = null;
    do {
      const page: PullPage = await client.pull(sinceRev, cursor);
      nextRev ??= page.server_rev;
      for (const change of page.changes) {
        await mergeChange(change, unsynced, result, onConflict);
      }
      cursor = page.next_cursor;
    } while (cursor);
    if (nextRev !== null) await setSetting(LAST_REV_KEY, String(nextRev));
    await setSetting(LAST_SYNC_KEY, new Date().toISOString());

    await queueFirstPush();
    await pushOutbox(client, result);
  } catch (err) {
    if (err instanceof NetworkError) return emptyResult('offline');
    throw err;
  }
  return result;
}

/**
 * Push only, no pull. Safe offline: returns outcome 'offline' instead of throwing.
 * Use it before an action that needs the server to know a row already (for example an import
 * that uses an account the user just added). Sample data: nothing is sent.
 */
export async function flushOutbox(client: SyncClient = defaultClient): Promise<SyncResult> {
  if (await isSampleActive()) return emptyResult('sample');
  const result = emptyResult();
  try {
    await pushOutbox(client, result);
  } catch (err) {
    if (err instanceof NetworkError) return emptyResult('offline');
    throw err;
  }
  return result;
}

/** Changes the server refused at least once and that are still waiting to be retried. For the Server tab. */
export async function getRejectedChanges(): Promise<Array<RejectedChange & { retries: number }>> {
  return (await getOutbox())
    .filter((entry) => entry.retries > 0)
    .map((entry) => ({
      entity: entry.entity,
      id: String(entry.payload.id),
      reason: entry.last_error ?? DEFAULT_REASON,
      retries: entry.retries
    }));
}
