// Automatic sync after local writes. Debounced: a burst of writes causes one sync run.
// Each run is the normal syncNow (pull, merge, push). Runs never overlap: a write that arrives
// during a run causes at most one more run after it.
import { syncNow, type SyncClient, type SyncResult } from './sync';

/** Quiet time after the last local write before a sync starts. */
export const AUTO_SYNC_DELAY_MS = 1000;

let enabled = typeof window !== 'undefined'; // browser only; tests turn it on explicitly
let client: SyncClient | undefined;
let delayMs = AUTO_SYNC_DELAY_MS;
let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;
let rerun = false;
let lastResult: SyncResult | null = null;
let lastError: string | null = null;

/** Tests and the app shell can change the switch, the client and the delay. */
export function configureAutoSync(options: { enabled?: boolean; client?: SyncClient; delayMs?: number }): void {
  if (options.enabled !== undefined) enabled = options.enabled;
  if (options.client !== undefined) client = options.client;
  if (options.delayMs !== undefined) delayMs = options.delayMs;
}

/** Called after every local write that queues an outbox entry. Cheap: it only resets a timer. */
export function noteLocalWrite(): void {
  if (!enabled) return;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void run();
  }, delayMs);
}

/** The result of the last automatic run, or null before the first one. */
export function getLastAutoSyncResult(): SyncResult | null {
  return lastResult;
}

/** The last automatic run's error text (not a network error: those are 'offline' results). */
export function getLastAutoSyncError(): string | null {
  return lastError;
}

async function runOnce(): Promise<void> {
  try {
    lastResult = await syncNow(undefined, client);
    lastError = null;
  } catch (err) {
    lastError = err instanceof Error ? err.message : 'Sync failed.';
  }
}

/** Runs one sync now, or marks one more run when a run is already going. Never throws. */
export function run(): Promise<void> {
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    do {
      rerun = false;
      await runOnce();
    } while (rerun);
  })().finally(() => {
    running = null;
  });
  return running;
}

/** Test helper: wait until no run is going and no timer is waiting. */
export async function settleAutoSync(): Promise<void> {
  while (timer !== null || running !== null) {
    if (running) await running;
    else await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}
