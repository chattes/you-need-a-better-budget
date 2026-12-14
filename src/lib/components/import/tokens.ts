// Token numbers for the import progress line. Plain code (no locale), so the text is the same on every machine.
import { COPY } from './copy';

/** Whole number with commas: 1200 -> "1,200". */
export function formatTokens(n: number): string {
  const whole = Math.max(0, Math.round(n));
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** "AI used 1,200 of 400,000 tokens". `used` is input tokens; `cap` is the per-batch limit. */
export function aiUsedLine(used: number, cap: number): string {
  return COPY.aiUsed(formatTokens(used), formatTokens(cap));
}
