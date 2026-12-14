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

/**
 * Readable casing for a payee name. All-caps or all-lowercase text becomes Title Case
 * ("GROCERY MART SYNTH" -> "Grocery Mart Synth"). Mixed case is kept as typed ("McDonald's").
 * Used for the review table and for the payee name saved on commit. Never used for matching.
 */
export function displayPayee(raw: string): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (/[A-Z]/.test(text) && /[a-z]/.test(text)) return text;
  return text.toLowerCase().replace(/(^|[ \-/&])([a-z])/g, (_all, sep: string, ch: string) => sep + ch.toUpperCase());
}

/**
 * The payee name the user sees and that is saved on commit. If the user did not edit the payee,
 * it is the readable original text. If they did, it is their text. Matching keys are not changed here.
 */
export function payeeNameFor(descriptionRaw: string, payeeClean: string): string {
  if (payeeClean === normalisePayee(descriptionRaw)) return displayPayee(descriptionRaw);
  return displayPayee(payeeClean);
}
