// State for the dashboard summary card (plan 10). Pure: no network, no timers, no storage.
// The store feeds events in; the card reads the state out. The 30-minute rule for automatic refreshes lives here.

/** The most often an automatic refresh may run. A click on Refresh is not limited by this. */
export const AUTO_REFRESH_MIN_MS = 30 * 60 * 1000;

export type SummaryStatus = 'idle' | 'loading' | 'streaming' | 'ready' | 'error' | 'no_key';

export interface SummaryState {
  status: SummaryStatus;
  /** The AI text on show: the cached text, or the part streamed so far. Null when there is none. */
  text: string | null;
  /** The text kept from before a refresh started. Put back when that refresh fails. */
  savedText: string | null;
  dataHash: string | null;
  createdAt: string | null;
  /** True when the numbers changed since the cached text was written. */
  stale: boolean;
  /** True when a usable AI key is saved on the server. */
  aiConfigured: boolean;
  /** A calm line for the user when something failed. Empty when all is well. */
  message: string;
  /** True once the current refresh has sent its first piece of text. Until then the cached text stays on show. */
  streamed: boolean;
}

export const INITIAL_SUMMARY: SummaryState = {
  status: 'idle',
  text: null,
  savedText: null,
  dataHash: null,
  createdAt: null,
  stale: false,
  aiConfigured: false,
  message: '',
  streamed: false
};

export type SummaryEvent =
  | { type: 'load_started' }
  | {
      type: 'loaded';
      text: string | null;
      dataHash: string;
      createdAt: string | null;
      stale: boolean;
      aiConfigured: boolean;
    }
  | { type: 'load_failed'; message: string }
  | { type: 'refresh_started' }
  | { type: 'delta'; text: string }
  | { type: 'refresh_done'; dataHash: string; createdAt: string }
  | { type: 'refresh_failed'; message: string }
  | { type: 'no_key'; message: string };

/** Applies one event. Never throws: unknown combinations keep the state as it is. */
export function reduceSummary(state: SummaryState, event: SummaryEvent): SummaryState {
  switch (event.type) {
    case 'load_started':
      return { ...state, status: 'loading', message: '' };
    case 'loaded':
      return {
        ...state,
        status: state.status === 'streaming' ? state.status : 'ready',
        text: event.text,
        dataHash: event.dataHash,
        createdAt: event.createdAt,
        stale: event.stale,
        aiConfigured: event.aiConfigured,
        message: ''
      };
    case 'load_failed':
      return { ...state, status: 'error', message: event.message };
    case 'refresh_started':
      return { ...state, status: 'streaming', savedText: state.text, streamed: false, message: '' };
    case 'delta':
      if (state.status !== 'streaming') return state;
      return { ...state, text: (state.streamed ? (state.text ?? '') : '') + event.text, streamed: true };
    case 'refresh_done':
      return {
        ...state,
        status: 'ready',
        savedText: null,
        streamed: false,
        dataHash: event.dataHash,
        createdAt: event.createdAt,
        stale: false,
        aiConfigured: true,
        message: ''
      };
    case 'refresh_failed':
      // The old text stays. A failed refresh never throws the cached summary away.
      return {
        ...state,
        status: 'ready',
        text: state.savedText,
        savedText: null,
        streamed: false,
        message: event.message
      };
    case 'no_key':
      return {
        ...state,
        status: 'no_key',
        text: state.savedText,
        savedText: null,
        streamed: false,
        aiConfigured: false,
        message: event.message
      };
  }
}

/** Input for the automatic refresh decision. Times are epoch milliseconds. */
export interface AutoRefreshInput {
  aiConfigured: boolean;
  /** The numbers changed since the cached text was written. */
  stale: boolean;
  /** There is no cached text at all. */
  missing: boolean;
  /** Sample data is on. Sample numbers never go to the AI. */
  sample: boolean;
  /** When the last automatic refresh started, or null. */
  lastAutoAt: number | null;
  now: number;
}

/**
 * Should the Dashboard refresh the summary by itself when it opens?
 * Only with a usable key, only when the text is stale or missing, never in sample mode,
 * and never more than once per AUTO_REFRESH_MIN_MS. A clock that went back does not block it.
 */
export function shouldAutoRefresh(input: AutoRefreshInput): boolean {
  if (!input.aiConfigured || input.sample) return false;
  if (!input.stale && !input.missing) return false;
  const last = input.lastAutoAt;
  if (last !== null && input.now >= last && input.now - last < AUTO_REFRESH_MIN_MS) return false;
  return true;
}

/** Parses the stored last-auto time. Anything that is not a positive whole number counts as "never". */
export function parseLastAuto(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The text on show: the AI text when there is some, else null (the card then shows the plain summary). */
export function aiTextOnShow(state: SummaryState): string | null {
  return state.text !== null && state.text.trim() !== '' ? state.text.trim() : null;
}
