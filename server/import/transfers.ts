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
