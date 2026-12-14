// Summary card state and the 30-minute automatic refresh rule. Pure functions, fake clock. No network.
import { describe, expect, it } from 'vitest';
import {
  AUTO_REFRESH_MIN_MS,
  INITIAL_SUMMARY,
  aiTextOnShow,
  parseLastAuto,
  reduceSummary,
  shouldAutoRefresh,
  type SummaryEvent,
  type SummaryState
} from '$lib/stores/summary-flow';

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

function run(events: SummaryEvent[], from: SummaryState = INITIAL_SUMMARY): SummaryState {
  return events.reduce((s, e) => reduceSummary(s, e), from);
}

const LOADED_WITH_TEXT: SummaryEvent = {
  type: 'loaded',
  text: 'Old text.',
  dataHash: 'h1',
  createdAt: '2026-12-13T11:00:00.000Z',
  stale: false,
  aiConfigured: true
};

describe('automatic refresh rule (30 minutes)', () => {
  const base = { aiConfigured: true, stale: true, missing: false, sample: false, lastAutoAt: null, now: T0 };

  it('runs when a key is saved and the text is stale or missing', () => {
    expect(shouldAutoRefresh(base)).toBe(true);
    expect(shouldAutoRefresh({ ...base, stale: false, missing: true })).toBe(true);
  });

  it('does nothing without a key, when the text is fresh, or in sample mode', () => {
    expect(shouldAutoRefresh({ ...base, aiConfigured: false })).toBe(false);
    expect(shouldAutoRefresh({ ...base, stale: false })).toBe(false);
    expect(shouldAutoRefresh({ ...base, sample: true })).toBe(false);
  });

  it('is blocked for 30 minutes after the last automatic run, and allowed again after', () => {
    const last = T0 - 5 * MIN;
    expect(shouldAutoRefresh({ ...base, lastAutoAt: last, now: T0 })).toBe(false);
    expect(shouldAutoRefresh({ ...base, lastAutoAt: last, now: last + AUTO_REFRESH_MIN_MS - 1 })).toBe(false);
    expect(shouldAutoRefresh({ ...base, lastAutoAt: last, now: last + AUTO_REFRESH_MIN_MS })).toBe(true);
    expect(shouldAutoRefresh({ ...base, lastAutoAt: last, now: last + 31 * MIN })).toBe(true);
  });

  it('a clock that went back does not block it forever', () => {
    expect(shouldAutoRefresh({ ...base, lastAutoAt: T0 + 60 * MIN, now: T0 })).toBe(true);
  });

  it('parses the stored time and treats anything odd as never', () => {
    expect(parseLastAuto(String(T0))).toBe(T0);
    expect(parseLastAuto(null)).toBeNull();
    expect(parseLastAuto('')).toBeNull();
    expect(parseLastAuto('abc')).toBeNull();
    expect(parseLastAuto('-5')).toBeNull();
    expect(parseLastAuto('1.5')).toBeNull();
  });
});

describe('summary card state', () => {
  it('loading keeps nothing, then the cached text and its date are shown', () => {
    const s = run([{ type: 'load_started' }, LOADED_WITH_TEXT]);
    expect(s.status).toBe('ready');
    expect(aiTextOnShow(s)).toBe('Old text.');
    expect(s.createdAt).toBe('2026-12-13T11:00:00.000Z');
    expect(s.aiConfigured).toBe(true);
  });

  it('a failed load shows a calm message and no AI text', () => {
    const s = run([{ type: 'load_started' }, { type: 'load_failed', message: 'Nope.' }]);
    expect(s.status).toBe('error');
    expect(s.message).toBe('Nope.');
    expect(aiTextOnShow(s)).toBeNull();
  });

  it('while a refresh streams, the old text stays until the first piece arrives, then the new text replaces it', () => {
    const started = run([LOADED_WITH_TEXT, { type: 'refresh_started' }]);
    expect(started.status).toBe('streaming');
    expect(aiTextOnShow(started)).toBe('Old text.');
    const first = reduceSummary(started, { type: 'delta', text: 'New ' });
    expect(aiTextOnShow(first)).toBe('New');
    const second = reduceSummary(first, { type: 'delta', text: 'text.' });
    expect(aiTextOnShow(second)).toBe('New text.');
  });

  it('a delta that repeats the old text does not restart the new text', () => {
    const s = run([
      { type: 'loaded', text: 'Same', dataHash: 'h', createdAt: null, stale: true, aiConfigured: true },
      { type: 'refresh_started' },
      { type: 'delta', text: 'Same' },
      { type: 'delta', text: ' more' }
    ]);
    expect(aiTextOnShow(s)).toBe('Same more');
  });

  it('a done event stores the new hash and date, and clears stale', () => {
    const s = run([
      LOADED_WITH_TEXT,
      { type: 'refresh_started' },
      { type: 'delta', text: 'Fresh.' },
      { type: 'refresh_done', dataHash: 'h2', createdAt: '2026-12-13T12:30:00.000Z' }
    ]);
    expect(s).toMatchObject({ status: 'ready', text: 'Fresh.', dataHash: 'h2', stale: false, message: '' });
  });

  it('a failed refresh keeps the old text and shows the calm line', () => {
    const s = run([
      LOADED_WITH_TEXT,
      { type: 'refresh_started' },
      { type: 'delta', text: 'Half a new ' },
      { type: 'refresh_failed', message: 'The AI provider did not answer within 60 seconds.' }
    ]);
    expect(s.status).toBe('ready');
    expect(aiTextOnShow(s)).toBe('Old text.');
    expect(s.message).toBe('The AI provider did not answer within 60 seconds.');
  });

  it('a refresh with no key moves to no_key and keeps the old text', () => {
    const s = run([LOADED_WITH_TEXT, { type: 'refresh_started' }, { type: 'no_key', message: 'Add a key.' }]);
    expect(s).toMatchObject({ status: 'no_key', aiConfigured: false, message: 'Add a key.' });
    expect(aiTextOnShow(s)).toBe('Old text.');
  });

  it('a delta outside a refresh changes nothing', () => {
    const s = run([LOADED_WITH_TEXT]);
    expect(reduceSummary(s, { type: 'delta', text: 'x' })).toBe(s);
  });

  it('blank text is not shown as AI text', () => {
    expect(aiTextOnShow({ ...INITIAL_SUMMARY, text: '   ' })).toBeNull();
    expect(aiTextOnShow({ ...INITIAL_SUMMARY, text: '  Hi.  ' })).toBe('Hi.');
  });
});
