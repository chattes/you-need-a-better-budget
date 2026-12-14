// First-run guide steps: each step is done or open because of the data (pure, no network).
import { describe, expect, it } from 'vitest';
import {
  dismissedFrom,
  firstRunProgress,
  firstRunSteps,
  firstRunVisible,
  type FirstRunInput
} from '$lib/components/layout/first-run';

const EMPTY: FirstRunInput = { accountCount: 0, transactionCount: 0, unfinishedBatch: false, dismissed: false };

describe('first-run steps', () => {
  it('a new user: step 1 is the first open step, step 3 is locked', () => {
    const steps = firstRunSteps(EMPTY);
    expect(steps.map((s) => s.id)).toEqual(['account', 'statements', 'review', 'summary']);
    expect(steps[0]).toMatchObject({ done: false, enabled: true, current: true });
    expect(steps[1]).toMatchObject({ done: false, enabled: true, current: false });
    expect(steps[2]).toMatchObject({ done: false, enabled: false, current: false });
    expect(steps[3]).toMatchObject({ done: false, enabled: false });
  });

  it('an account makes step 1 done and moves the current step on', () => {
    const steps = firstRunSteps({ ...EMPTY, accountCount: 1 });
    expect(steps[0]!.done).toBe(true);
    expect(steps[1]!.current).toBe(true);
  });

  it('an unfinished import enables step 3 and it is the current step', () => {
    const steps = firstRunSteps({ ...EMPTY, accountCount: 1, unfinishedBatch: true });
    expect(steps[2]).toMatchObject({ enabled: true, done: false });
    // Step 2 is still the first open step until a transaction exists.
    expect(steps[1]).toMatchObject({ current: true });
  });

  it('transactions make steps 2 and 3 done, and step 4 can be used', () => {
    const steps = firstRunSteps({ ...EMPTY, accountCount: 1, transactionCount: 12 });
    expect(steps[1]!.done).toBe(true);
    expect(steps[2]!.done).toBe(true);
    expect(steps[3]).toMatchObject({ enabled: true, done: false, current: true });
    expect(firstRunProgress(steps)).toEqual({ done: 3, total: 4 });
  });

  it('step 4 is never marked done by data', () => {
    const steps = firstRunSteps({ ...EMPTY, accountCount: 1, transactionCount: 1 });
    expect(steps[3]!.done).toBe(false);
  });
});

describe('first-run visibility', () => {
  it('shows until dismissed', () => {
    expect(firstRunVisible({ dismissed: false })).toBe(true);
    expect(firstRunVisible({ dismissed: true })).toBe(false);
  });
});

describe('dismissed: local copy first, then the server copy', () => {
  it('a local "true" dismisses, and the server is not needed', () => {
    expect(dismissedFrom('true', undefined)).toEqual({ dismissed: true, saveLocally: false });
  });

  it('no local copy and the server says "true": dismissed, and saved locally', () => {
    expect(dismissedFrom(null, 'true')).toEqual({ dismissed: true, saveLocally: true });
  });

  it('no local copy and the server has no value: not dismissed', () => {
    expect(dismissedFrom(null, null)).toEqual({ dismissed: false, saveLocally: false });
  });

  it('no local copy and the server could not be reached: not dismissed (the guide shows)', () => {
    expect(dismissedFrom(null, undefined)).toEqual({ dismissed: false, saveLocally: false });
  });
});
