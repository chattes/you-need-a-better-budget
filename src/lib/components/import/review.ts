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
  /** Non-duplicate rows still pending (ready + needs a look). Commit is refused while this is above 0. */
  pending: number;
  approved: number;
  skipped: number;
}

export function countRows(rows: readonly ImportRow[]): ReviewCounts {
  const c: ReviewCounts = { ready: 0, needsLook: 0, alreadyIn: 0, transfers: 0, pending: 0, approved: 0, skipped: 0 };
  for (const row of rows) {
    if (isDuplicate(row)) {
      c.alreadyIn++;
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

/** Rows for one filter tab. Duplicates are never in these lists (they sit in their own closed section). */
export function rowsForFilter(rows: readonly ImportRow[], filter: ReviewFilter): ImportRow[] {
  const visible = rows.filter((r) => !isDuplicate(r));
  if (filter === 'needs') return visible.filter(needsLook);
  if (filter === 'flagged') return visible.filter((r) => flagsOf(r).length > 0);
  return visible;
}

/** Ids for "Approve all": ready rows only. Never duplicates, never rows still needing a look. */
export function readyIds(rows: readonly ImportRow[]): string[] {
  return rows.filter(isReady).map((r) => r.id);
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
