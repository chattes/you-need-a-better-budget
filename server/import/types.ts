// Shared types for the statement import pipeline (plan section 8). Server only.

export type FileKind = 'csv' | 'ofx' | 'qfx' | 'pdf';

/** Account hints read from a file. Used to guess the account, never stored as an account. */
export interface AccountHint {
  name?: string;
  /** Last 4 digits of the account or card number. */
  last4?: string;
  /** OFX ACCTID, as the bank sent it. */
  acctId?: string;
}

export interface ParsedRow {
  date: string; // YYYY-MM-DD
  amountCents: number; // signed, expense negative
  description: string; // raw text, never changed later
  fitid: string | null;
  accountHint: AccountHint | null;
  /** Set when the whole file needs a look (for example a PDF total with the sign flipped). */
  needsReview?: boolean;
}

export interface Period {
  start: string;
  end: string;
}

export interface ParseResult {
  rows: ParsedRow[];
  /** Plain English notes shown to the user. */
  warnings: string[];
  /** Rows not kept, counted by reason (e.g. no_date, no_amount). */
  dropped: Record<string, number>;
  /** First account found (kept for the file summary). */
  account: AccountHint | null;
  /** Every account found in the file (OFX can hold several statements). */
  accounts: AccountHint[];
  period: Period | null;
}

export function emptyResult(): ParseResult {
  return { rows: [], warnings: [], dropped: {}, account: null, accounts: [], period: null };
}

export function countDrop(result: ParseResult, reason: string, n = 1): void {
  result.dropped[reason] = (result.dropped[reason] ?? 0) + n;
}

/** Words for each skip reason: [one, many]. Plain words, so "1 row" and "2 rows" read right. */
const DROP_TEXT: Record<string, [string, string]> = {
  no_date: ['row with no readable date', 'rows with no readable date'],
  no_amount: ['row with no readable amount', 'rows with no readable amount'],
  unreadable: ['unreadable line', 'unreadable lines'],
  ai_reply_invalid: ['row from an unreadable AI reply', 'rows from an unreadable AI reply'],
  pdf_no_text: ['page with no text', 'pages with no text'],
};

/** Adds one warning line that says how many rows were skipped, by reason. Called by each parser. */
export function withDropNote(result: ParseResult): ParseResult {
  const parts = Object.entries(result.dropped)
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => {
      const words = DROP_TEXT[reason];
      return words ? `${n} ${n === 1 ? words[0] : words[1]}` : `${n} ${reason}`;
    });
  if (parts.length > 0) result.warnings.push(`Skipped: ${parts.join(', ')}.`);
  return result;
}

/** Min and max date of the rows, or null when there are none. */
export function periodOf(rows: readonly ParsedRow[]): Period | null {
  if (rows.length === 0) return null;
  let start = rows[0]!.date;
  let end = rows[0]!.date;
  for (const row of rows) {
    if (row.date < start) start = row.date;
    if (row.date > end) end = row.date;
  }
  return { start, end };
}

/** Checks a YYYY-MM-DD date is a real calendar day. */
export function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function toIsoDate(y: number, m: number, d: number): string | null {
  if (!isRealDate(y, m, d)) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
