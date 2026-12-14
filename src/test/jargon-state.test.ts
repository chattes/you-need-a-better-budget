// The Jargon tooltip state machine (pure, no DOM). Each test is a sequence of the events the component sends.
import { describe, expect, it } from 'vitest';
import { CLOSED, nextJargon, runJargon, type JargonEvent, type JargonState } from '$lib/components/ui/jargon-state';

const open = (s: JargonState) => s.open;

describe('jargon tooltip: hover, click, tap, keyboard', () => {
  it('hover opens and leaving closes it when nothing pinned it', () => {
    const s = runJargon(['enter', 'leave']);
    expect(s).toEqual(CLOSED);
    expect(open(runJargon(['enter']))).toBe(true);
  });

  it('hover then click stays open (the click that follows hover does not close it)', () => {
    const s = runJargon(['enter', 'click']);
    expect(s).toEqual({ open: true, pinned: true });
    // Moving the mouse away keeps a pinned tooltip open.
    expect(open(nextJargon(s, 'leave'))).toBe(true);
  });

  it('a second click on a pinned tooltip closes it', () => {
    expect(open(runJargon(['enter', 'click', 'click']))).toBe(false);
    expect(runJargon(['click', 'click'])).toEqual(CLOSED);
  });

  it('a click alone opens it and pins it (touch with no hover events)', () => {
    expect(runJargon(['click'])).toEqual({ open: true, pinned: true });
  });

  it('tap on touch: pointer enter, then pointer leave after lift, then click, stays open', () => {
    expect(runJargon(['enter', 'leave', 'click'])).toEqual({ open: true, pinned: true });
  });

  it('tap outside closes a pinned tooltip', () => {
    expect(open(runJargon(['click', 'outside']))).toBe(false);
  });

  it('tap outside closes a hover-opened tooltip too', () => {
    expect(open(runJargon(['enter', 'outside']))).toBe(false);
  });

  it('Escape closes, whether it was opened by hover, focus or click', () => {
    expect(open(runJargon(['enter', 'escape']))).toBe(false);
    expect(open(runJargon(['focus', 'escape']))).toBe(false);
    expect(open(runJargon(['click', 'escape']))).toBe(false);
  });

  it('focus opens (keyboard) and blur closes', () => {
    expect(open(runJargon(['focus']))).toBe(true);
    expect(open(runJargon(['focus', 'blur']))).toBe(false);
  });

  it('keyboard: focus, then Enter (a click) pins it; Tab away (blur) closes it', () => {
    expect(runJargon(['focus', 'click'])).toEqual({ open: true, pinned: true });
    expect(open(runJargon(['focus', 'click', 'blur']))).toBe(false);
  });

  it('touch sequence with focus: enter, focus, click, then outside tap closes', () => {
    const s = runJargon(['enter', 'focus', 'click']);
    expect(s).toEqual({ open: true, pinned: true });
    expect(open(nextJargon(s, 'outside'))).toBe(false);
  });

  it('the state machine has no event that leaves a pinned tooltip open after Escape', () => {
    const all: JargonEvent[] = ['enter', 'leave', 'focus', 'blur', 'click', 'escape', 'outside'];
    for (const first of all) {
      for (const second of all) {
        const s = runJargon([first, second, 'escape']);
        expect(s).toEqual(CLOSED);
      }
    }
  });
});
