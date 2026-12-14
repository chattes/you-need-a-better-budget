// Payee cleaning for imported rows (plan section 8.2 step 4).
// description_raw is never changed; this only makes the text used for rules and dedupe.

/**
 * lowercase; drop "#123" store numbers, "*CODE" processor tags, "XXXX1234" card masks and
 * digit runs longer than 3; collapse spaces; trim.
 */
export function normalisePayee(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/#\d+/g, ' ')
    .replace(/\*[\w-]*/g, ' ')
    .replace(/\bx{3,}\d*/g, ' ')
    .replace(/\d{4,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
