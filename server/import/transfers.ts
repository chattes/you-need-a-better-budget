// Transfer pairing (plan 8.2 stage 8). Two rows make a transfer when: same absolute amount, opposite
// sign, different accounts, within 3 days, and at least one of them has a transfer-like flag.
export interface TransferCandidate {
  index: number;
  date: string;
  amountCents: number;
  accountId: string | null;
  flagged: boolean;
  duplicate: boolean;
}

const MAX_DAYS = 3;

/**
 * Payee words that suggest a move between accounts (card payments, transfers). Matched as whole words,
 * case ignored, against the cleaned payee. Used only for same-account pairs (see pairSameAccount).
 * Keep the list short: a word here can make two same-amount rows pair, so each word must be a clear signal.
 */
export const TRANSFER_KEYWORDS = [
  'payment',
  'thank you',
  'transfer',
  'e-transfer',
  'autopay',
  'visa',
  'mastercard',
  'amex',
  'pmt',
] as const;

const KEYWORD_PATTERN = new RegExp(
  `\\b(?:${TRANSFER_KEYWORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|')})\\b`,
  'i',
);

/** True when the payee text has one of TRANSFER_KEYWORDS as a whole word. */
export function hasTransferKeyword(payee: string): boolean {
  return KEYWORD_PATTERN.test(payee);
}

function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / 86_400_000;
}

/** Returns pairs of indexes. Each row is in at most one pair. Greedy, in file order. */
export function pairTransfers(rows: readonly TransferCandidate[]): Array<[number, number]> {
  const used = new Set<number>();
  const pairs: Array<[number, number]> = [];
  for (const a of rows) {
    if (used.has(a.index) || a.duplicate || !a.accountId) continue;
    const match = rows.find(
      (b) =>
        b.index !== a.index &&
        !used.has(b.index) &&
        !b.duplicate &&
        b.accountId !== null &&
        b.accountId !== a.accountId &&
        b.amountCents === -a.amountCents &&
        (a.flagged || b.flagged) &&
        Math.abs(dayNumber(a.date) - dayNumber(b.date)) <= MAX_DAYS,
    );
    if (match) {
      used.add(a.index);
      used.add(match.index);
      pairs.push([a.index, match.index]);
    }
  }
  return pairs;
}

export interface SameAccountCandidate {
  index: number;
  date: string;
  amountCents: number;
  accountId: string;
  /** The file the row came from. Two rows of one file never pair here. */
  sourceFile: string;
  /** True when the row has a transfer flag (from AI) or a transfer keyword in its payee. */
  signal: boolean;
}

/**
 * Pairs two rows of ONE account that are really a move between two of the user's accounts. This is the
 * case when every statement goes into one household account: the bank debit and the card credit are both
 * in that account. A pair needs: same absolute amount, opposite sign, different source file, dates within
 * 3 days, and at least one row with a signal. Each row pairs at most once. The closest date wins a tie
 * (then the lower index). Deterministic: rows are handled in index order.
 */
export function pairSameAccount(rows: readonly SameAccountCandidate[]): Array<[number, number]> {
  const ordered = [...rows].sort((x, y) => x.index - y.index);
  const used = new Set<number>();
  const pairs: Array<[number, number]> = [];
  for (const a of ordered) {
    if (used.has(a.index) || a.amountCents === 0) continue;
    let best: SameAccountCandidate | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    for (const b of ordered) {
      if (b.index === a.index || used.has(b.index)) continue;
      if (b.accountId !== a.accountId || b.sourceFile === a.sourceFile) continue;
      if (b.amountCents !== -a.amountCents) continue;
      if (!a.signal && !b.signal) continue;
      const gap = Math.abs(dayNumber(a.date) - dayNumber(b.date));
      if (gap > MAX_DAYS) continue;
      // Ordered by index, so a later candidate wins only on a strictly closer date.
      if (gap < bestGap) {
        best = b;
        bestGap = gap;
      }
    }
    if (best) {
      used.add(a.index);
      used.add(best.index);
      pairs.push([a.index, best.index]);
    }
  }
  return pairs;
}

/** Plain reason shown on a row that is left out. Same text on both rows of a pair. */
export const LEFT_OUT_REASON = 'A transfer between your own accounts. Skipped so it is not counted twice.';

/** Marks a proposal as one leg of a left-out same-account pair. `partnerId` is the other row's id. */
export function markLeftOut(proposal: { internal_pair?: boolean; pair_id?: string; skip_reason?: string }, partnerId: string): void {
  proposal.internal_pair = true;
  proposal.pair_id = partnerId;
  proposal.skip_reason = LEFT_OUT_REASON;
}
