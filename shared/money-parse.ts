// Amount text to integer cents, for bank statement files. Dot decimal only.
// Accepts: "1,234.56", "1234.5", "-12.34", "(12.34)", "$12.34", "€5", "12.34 CAD", "CAD 12.34",
// "12.34-", "12.34 DR", "12.34 CR", "+7". Only these may appear: currency symbols, whitespace,
// thousands commas, sign markers, parentheses, a trailing "-", and the words DR, CR, CAD, USD, EUR, GBP.
// Any other letter (for example "1e3" or "12.34 AB") returns null, so the row is dropped, not misread.
// Anything else also returns null (the caller counts the row as unreadable).

const SHAPE = /^\d{1,3}(,\d{3})*(\.\d{1,2})?$|^\d+(\.\d{1,2})?$/;

export function parseAmountToCents(input: string): number | null {
  let text = input.trim().replace(/[−‒–—]/g, '-');
  if (!text) return null;

  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1).trim();
  }

  // Words and symbols that carry no digits. Removed anywhere; anything else with a letter fails SHAPE below.
  text = text.replace(/(CAD|USD|EUR|GBP)/gi, '').replace(/[$€£¥]/g, '').trim();

  // DR = debit (negative). CR = credit (positive). A trailing "-" is also a negative marker.
  const marker = /(DR|CR)$/i.exec(text);
  if (marker) {
    if (marker[1]!.toUpperCase() === 'DR') negative = true;
    text = text.slice(0, marker.index).trim();
  }
  if (/-$/.test(text)) {
    negative = true;
    text = text.slice(0, -1).trim();
  }
  if (/^[+-]/.test(text)) {
    if (text.startsWith('-')) negative = true;
    text = text.slice(1);
  }
  text = text.replace(/\s+/g, '');
  if (!SHAPE.test(text)) return null;

  const [whole = '0', frac = ''] = text.replace(/,/g, '').split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}
