// Rule matching shared by the browser (rules store) and the server (import categorise).
// Same semantics as the original store code: case-insensitive substring, longest pattern wins.

export interface RuleLike {
  merchant_pattern: string;
}

/** The rule whose pattern is a substring of the text. Longest pattern wins. Null when none match. */
export function matchRule<T extends RuleLike>(description: string, rules: readonly T[]): T | null {
  const text = description.trim().toLowerCase();
  if (!text) return null;
  let best: T | null = null;
  for (const r of rules) {
    const pattern = r.merchant_pattern.toLowerCase();
    if (pattern && text.includes(pattern) && (!best || pattern.length > best.merchant_pattern.length)) {
      best = r;
    }
  }
  return best;
}
