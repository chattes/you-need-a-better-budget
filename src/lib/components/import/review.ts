// Pure helpers for the review step: which rows are ready, the summary counts, the filters and file checks.
import type { ImportRow } from '$lib/api/import-client';

/** Same threshold the server uses for "ready" (server/import/categorize.ts REVIEW_CONFIDENCE). */
export const REVIEW_CONFIDENCE = 0.6;

export type ReviewFilter = 'needs' | 'all' | 'flagged';

/** Flags the server can put on a row (server/import/categorize.ts ROW_FLAGS). */
export const FLAG_ORDER = ['transfer', 'credit_card_payment', 'refund', 'subscription', 'income'] as const;

export function flagsOf(row: ImportRow): string[] {
  const flags = Array.isArray(row.proposal?.flags) ? row.proposal.flags : [];
  return flags.filter((f): f is string => typeof f === 'string');
}

export function isDuplicate(row: ImportRow): boolean {
  return row.is_duplicate === true;
}

/** Sorted enough to approve with one click: pending, not a duplicate, and decided (rule, you, or AI with enough confidence). */
export function isReady(row: ImportRow): boolean {
  if (isDuplicate(row) || row.status !== 'pending') return false;
  if (row.decided_by === 'user' || row.decided_by === 'rule') return true;
  if (row.decided_by === 'ai') return Number(row.proposal?.confidence ?? 0) >= REVIEW_CONFIDENCE;
  return false;
}

/** Pending, not a duplicate, and not ready: someone must look at it. */
export function needsLook(row: ImportRow): boolean {
  return !isDuplicate(row) && row.status === 'pending' && !isReady(row);
}

/**
 * Left out by the server as one leg of a move between the user's own accounts (status skipped, proposal
 * internal_pair). Not counted as spending and not written at commit, until the user includes it.
 */
export function isLeftOut(row: ImportRow): boolean {
  return !isDuplicate(row) && row.status === 'skipped' && row.proposal?.internal_pair === true;
}

/** Plain reason from the server for a left-out row. Null when the server sent none. */
export function leftOutReason(row: ImportRow): string | null {
  const reason = row.proposal?.skip_reason;
  return typeof reason === 'string' && reason.trim() !== '' ? reason : null;
}

export function isTransfer(row: ImportRow): boolean {
  const flags = flagsOf(row);
  return row.proposal?.type === 'transfer' || flags.includes('transfer') || flags.includes('credit_card_payment');
}

export interface ReviewCounts {
  /** Ready and pending, not a duplicate. These are the bulk-approve rows. */
  ready: number;
  /** Pending, not ready, not a duplicate. */
  needsLook: number;
  /** Duplicates. Never approved. */
  alreadyIn: number;
  /** Non-duplicate rows that are transfers or card payments. */
  transfers: number;
  /** Legs of moves between own accounts, left out so they are not counted twice. Not in the other counts. */
  leftOut: number;
  /** Non-duplicate rows still pending (ready + needs a look). Commit is refused while this is above 0. */
  pending: number;
  approved: number;
  skipped: number;
}

export function countRows(rows: readonly ImportRow[]): ReviewCounts {
  const c: ReviewCounts = { ready: 0, needsLook: 0, alreadyIn: 0, transfers: 0, leftOut: 0, pending: 0, approved: 0, skipped: 0 };
  for (const row of rows) {
    if (isDuplicate(row)) {
      c.alreadyIn++;
      continue;
    }
    if (isLeftOut(row)) {
      c.leftOut++;
      continue;
    }
    if (row.status === 'approved') c.approved++;
    if (row.status === 'skipped') c.skipped++;
    if (row.status === 'pending') {
      c.pending++;
      if (isReady(row)) c.ready++;
      else c.needsLook++;
    }
    if (isTransfer(row)) c.transfers++;
  }
  return c;
}

/**
 * Rows for one filter tab. Duplicates and left-out rows are never in these lists: duplicates sit in their
 * own closed section, left-out rows in the "Left out" section.
 */
export function rowsForFilter(rows: readonly ImportRow[], filter: ReviewFilter): ImportRow[] {
  const visible = rows.filter((r) => !isDuplicate(r) && !isLeftOut(r));
  if (filter === 'needs') return visible.filter(needsLook);
  if (filter === 'flagged') return visible.filter((r) => flagsOf(r).length > 0);
  return visible;
}

/** Ids for "Approve all": ready rows only. Never duplicates, never rows still needing a look. */
export function readyIds(rows: readonly ImportRow[]): string[] {
  return rows.filter(isReady).map((r) => r.id);
}

/** The left-out rows, in file order. */
export function leftOutRows(rows: readonly ImportRow[]): ImportRow[] {
  return rows.filter(isLeftOut);
}

/** Rows the server would refuse to commit. Used to show "N items still need a look" before sending. */
export function pendingCount(rows: readonly ImportRow[]): number {
  return rows.filter((r) => !isDuplicate(r) && r.status === 'pending').length;
}

export type DecidedLabel = 'rule' | 'ai' | 'user' | 'none';

/** Who sorted this row. Unknown values read as not sorted. */
export function decidedLabel(row: ImportRow): DecidedLabel {
  const d = row.decided_by;
  return d === 'rule' || d === 'ai' || d === 'user' ? d : 'none';
}

/**
 * The numbers on the review cards. Every row that is not a duplicate and not a left-out leg lands in exactly one of
 * newRows, needLook or skipped. Duplicates and left-out legs have their own cards.
 *  - newRows: will be added to the budget: approved, or sorted and waiting for "Approve all".
 *  - needLook: still pending and not sorted well enough to approve in bulk.
 *  - skipped: the user (or a skip) left them out.
 *  - alreadyIn: already in the budget from an earlier import. Never added again.
 *  - leftOut: legs of a move between the user's own accounts. Not counted as spending.
 *  - transfers: rows in newRows that are transfers or card payments. Shown only when above 0.
 */
export interface SummaryCounts {
  newRows: number;
  needLook: number;
  skipped: number;
  alreadyIn: number;
  leftOut: number;
  transfers: number;
}

export function summaryCounts(rows: readonly ImportRow[]): SummaryCounts {
  const c: SummaryCounts = { newRows: 0, needLook: 0, skipped: 0, alreadyIn: 0, leftOut: 0, transfers: 0 };
  for (const row of rows) {
    if (isDuplicate(row)) {
      c.alreadyIn++;
    } else if (isLeftOut(row)) {
      c.leftOut++;
    } else if (row.status === 'approved' || (row.status === 'pending' && isReady(row))) {
      c.newRows++;
      if (isTransfer(row)) c.transfers++;
    } else if (row.status === 'pending') {
      c.needLook++;
    } else if (row.status === 'skipped') {
      c.skipped++;
    }
  }
  return c;
}

/** Latest date (YYYY-MM-DD) among approved, non-duplicate rows. Null when none is approved. */
export function newestApprovedDate(rows: readonly ImportRow[]): string | null {
  let newest: string | null = null;
  for (const row of rows) {
    if (isDuplicate(row) || row.status !== 'approved') continue;
    if (newest === null || row.date > newest) newest = row.date;
  }
  return newest;
}
