// The dashboard summary store (plan 10). It talks to the server through summary-client.ts and keeps its state
// in summary-flow.ts. The "last automatic refresh" time is stored locally (IndexedDB settings).
import { getSummary, refreshSummary } from '$lib/api/summary-client';
import { ApiError, NetworkError } from '$lib/storage/api';
import { getSetting, setSetting } from '$lib/storage/indexeddb';
import { SUMMARY_COPY } from '$lib/components/dashboard/copy';
import {
  INITIAL_SUMMARY,
  parseLastAuto,
  reduceSummary,
  shouldAutoRefresh,
  type SummaryEvent,
  type SummaryState,
  type SummaryStatus
} from './summary-flow';

/** IndexedDB setting: when the last automatic refresh started (epoch milliseconds, as text). */
export const LAST_AUTO_KEY = 'summary_last_auto';

function failureText(e: unknown): string {
  if (e instanceof NetworkError) return SUMMARY_COPY.unreachable;
  if (e instanceof ApiError) return e.message;
  return SUMMARY_COPY.failed;
}

function createSummaryStore() {
  let state = $state.raw<SummaryState>(INITIAL_SUMMARY);
  let controller: AbortController | null = null;

  function apply(event: SummaryEvent) {
    state = reduceSummary(state, event);
  }

  // Read through a function: TypeScript would otherwise narrow the status after the checks above.
  const statusNow = (): SummaryStatus => state.status;

  /** Reads the cached summary. Never calls the AI. */
  async function load(clientDate?: string): Promise<void> {
    apply({ type: 'load_started' });
    try {
      const view = await getSummary(clientDate);
      apply({
        type: 'loaded',
        text: view.text,
        dataHash: view.data_hash,
        createdAt: view.created_at,
        stale: view.stale,
        aiConfigured: view.ai_configured
      });
    } catch (e) {
      apply({ type: 'load_failed', message: failureText(e) });
    }
  }

  /** One AI call. The cached text stays on show until the first piece of new text arrives. */
  async function refresh(clientDate?: string): Promise<void> {
    if (state.status === 'streaming') return;
    apply({ type: 'refresh_started' });
    controller = new AbortController();
    try {
      for await (const event of refreshSummary({ clientDate, signal: controller.signal })) {
        if (event.type === 'text_delta') apply({ type: 'delta', text: event.text });
        else if (event.type === 'done') apply({ type: 'refresh_done', dataHash: event.dataHash, createdAt: event.createdAt });
        else apply({ type: 'refresh_failed', message: event.message });
      }
      // The stream ended without a done or an error event (for example the connection dropped).
      if (statusNow() === 'streaming') apply({ type: 'refresh_failed', message: SUMMARY_COPY.stopped });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ai_not_configured') {
        apply({ type: 'no_key', message: e.message });
      } else {
        apply({ type: 'refresh_failed', message: failureText(e) });
      }
    } finally {
      controller = null;
    }
  }

  /**
   * Refreshes by itself when the rule in shouldAutoRefresh says so. The time is saved before the call,
   * so a failed call still counts toward the 30 minutes.
   */
  async function autoRefreshIfDue(clientDate: string | undefined, sample: boolean): Promise<boolean> {
    const lastAutoAt = parseLastAuto(await getSetting(LAST_AUTO_KEY));
    const due = shouldAutoRefresh({
      aiConfigured: state.aiConfigured,
      stale: state.stale,
      missing: state.text === null,
      sample,
      lastAutoAt,
      now: Date.now()
    });
    if (!due) return false;
    await setSetting(LAST_AUTO_KEY, String(Date.now()));
    await refresh(clientDate);
    return true;
  }

  /** Stops a refresh that is running (the card was closed). */
  function stop(): void {
    controller?.abort();
  }

  return {
    get state(): SummaryState {
      return state;
    },
    load,
    refresh,
    autoRefreshIfDue,
    stop
  };
}

export const summaryStore = createSummaryStore();
