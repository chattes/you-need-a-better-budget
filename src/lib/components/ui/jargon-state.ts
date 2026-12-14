// State of one Jargon tooltip. Pure (no DOM), so the sequences of hover, click, tap and keyboard can be tested.
//   open:   the definition is shown.
//   pinned: a click or tap opened it, so leaving with the mouse does not close it.
// Events: enter/leave = pointer over/out (mouse, or touch before and after the tap), focus/blur = keyboard focus,
// click = click or tap on the term, escape = Escape key, outside = a press outside the term.

export interface JargonState {
  open: boolean;
  pinned: boolean;
}

export type JargonEvent = 'enter' | 'leave' | 'focus' | 'blur' | 'click' | 'escape' | 'outside';

export const CLOSED: JargonState = { open: false, pinned: false };
const PINNED_OPEN: JargonState = { open: true, pinned: true };

export function nextJargon(state: JargonState, event: JargonEvent): JargonState {
  switch (event) {
    case 'enter':
    case 'focus':
      // Hover or focus opens it. A pinned tooltip stays pinned.
      return { open: true, pinned: state.pinned };
    case 'leave':
      // Leaving closes it, unless a click pinned it open.
      return state.pinned ? state : CLOSED;
    case 'click':
      // The click after a hover pins it open. A click on a pinned tooltip closes it.
      return state.pinned ? CLOSED : PINNED_OPEN;
    case 'blur':
    case 'escape':
    case 'outside':
      return CLOSED;
  }
}

/** Runs a sequence of events from the closed state. */
export function runJargon(events: JargonEvent[], start: JargonState = CLOSED): JargonState {
  return events.reduce(nextJargon, start);
}
