// Cache for the dashboard summary (plan 4.3 summary_cache, 5.7). One row, key 'dashboard'.
// The data_hash is a sha256 of the AI input plus the provider, model and prompt version. When the hash
// of the current numbers differs from the stored one, the stored text is stale.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SUMMARY_PROMPT_VERSION } from './prompt.ts';

export const SUMMARY_KEY = 'dashboard';

export interface CachedSummary {
  text: string;
  data_hash: string;
  model: string;
  created_at: string;
}

/** JSON with object keys in sorted order, at every depth. Same data always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** sha256 hex over the input, the provider, the model and the prompt version. Null provider/model = no key saved. */
export function summaryDataHash(
  input: Record<string, unknown>,
  provider: string | null,
  model: string | null
): string {
  const canonical = canonicalJson({ input, provider, model, prompt: SUMMARY_PROMPT_VERSION });
  return createHash('sha256').update(canonical).digest('hex');
}

export function readSummaryCache(db: DatabaseSync): CachedSummary | null {
  const row = db
    .prepare('SELECT text, data_hash, model, created_at FROM summary_cache WHERE cache_key = ?')
    .get(SUMMARY_KEY);
  if (!row) return null;
  return {
    text: String(row.text),
    data_hash: String(row.data_hash),
    model: String(row.model),
    created_at: String(row.created_at)
  };
}

export function writeSummaryCache(db: DatabaseSync, row: CachedSummary): void {
  db.prepare(
    `INSERT INTO summary_cache (cache_key, data_hash, model, text, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET
       data_hash = excluded.data_hash, model = excluded.model,
       text = excluded.text, created_at = excluded.created_at`
  ).run(SUMMARY_KEY, row.data_hash, row.model, row.text, row.created_at);
}
