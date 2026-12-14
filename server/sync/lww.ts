export type MergeDecision = 'apply' | 'skip';

/**
 * Pure last-write-wins rule (plan section 6).
 * - No stored row: apply.
 * - Incoming strictly newer: apply (deletes and undeletes included).
 * - Equal or older: skip. Equal means the first write on the server wins.
 */
export function decideMerge(stored: { updated_at: string } | undefined, incomingUpdatedAt: string): MergeDecision {
  if (!stored) return 'apply';
  return Date.parse(incomingUpdatedAt) > Date.parse(stored.updated_at) ? 'apply' : 'skip';
}
