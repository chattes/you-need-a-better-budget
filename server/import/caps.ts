// AI token caps (plan section 8.6). Limits come from env with the plan's defaults.
// Daily usage lives in the settings table under ai_usage_<YYYY-MM-DD>. That key is not in the
// settings API allow-list, so the browser cannot read or write it.
import type { DatabaseSync } from 'node:sqlite';

export interface ImportCaps {
  /** Per batch: input tokens the AI may read. Reached = the rest of the rows stay undecided. */
  maxInputTokens: number;
  /** Per batch: output tokens the AI may write. */
  maxOutputTokens: number;
  /** Per day, all AI routes. Reached = 429 cap_reached. */
  dailyTokenCap: number;
}

export const DEFAULT_CAPS: ImportCaps = {
  maxInputTokens: 400_000,
  maxOutputTokens: 60_000,
  dailyTokenCap: 1_000_000,
};

function readInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && /^\d+$/.test(value.trim()) && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function readCaps(env: Record<string, string | undefined> = process.env): ImportCaps {
  return {
    maxInputTokens: readInt(env.IMPORT_AI_MAX_INPUT_TOKENS, DEFAULT_CAPS.maxInputTokens),
    maxOutputTokens: readInt(env.IMPORT_AI_MAX_OUTPUT_TOKENS, DEFAULT_CAPS.maxOutputTokens),
    dailyTokenCap: readInt(env.AI_DAILY_TOKEN_CAP, DEFAULT_CAPS.dailyTokenCap),
  };
}

/** Local calendar day, YYYY-MM-DD. */
export function dayKey(now: Date): string {
  return now.toLocaleDateString('en-CA');
}

function usageKey(day: string): string {
  return `ai_usage_${day}`;
}

export function dailyUsed(db: DatabaseSync, day: string): number {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(usageKey(day));
  const n = Number(row?.value ?? 0);
  return Number.isSafeInteger(n) ? n : 0;
}

export function addDailyUsed(db: DatabaseSync, day: string, tokens: number, now: Date): void {
  const next = dailyUsed(db, day) + Math.max(0, Math.round(tokens));
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(usageKey(day), String(next), now.toISOString());
}

// Summary refreshes per day. Counted per AI call started (failed calls count too), in the same settings table.
function summaryUsageKey(day: string): string {
  return `summary_refresh_${day}`;
}

export function summaryRefreshesUsed(db: DatabaseSync, day: string): number {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(summaryUsageKey(day));
  const n = Number(row?.value ?? 0);
  return Number.isSafeInteger(n) ? n : 0;
}

export function addSummaryRefresh(db: DatabaseSync, day: string, now: Date): void {
  const next = summaryRefreshesUsed(db, day) + 1;
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(summaryUsageKey(day), String(next), now.toISOString());
}
