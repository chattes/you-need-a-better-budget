// Amount text to integer cents, for bank statement files. Dot decimal only.
// Accepts: "1,234.56", "1234.5", "-12.34", "(12.34)", "$12.34", "12.34 CAD", "12.34-", "12.34 DR", "12.34 CR".
// Anything else returns null (the caller counts the row as unreadable).

const SHAPE = /^\d{1,3}(,\d{3})*(\.\d{1,2})?$|^\d+(\.\d{1,2})?$/;

export function parseAmountToCents(input: string): number | null {
  let text = input.trim().replace(/[−‒–—]/g, '-');
  if (!text) return null;

  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1).trim();
  }
  if (/\bDR$/i.test(text) || /-$/.test(text)) negative = true;
  text = text.replace(/\b(DR|CR)$/i, '').replace(/-$/, '').trim();
  if (/^[+-]/.test(text)) {
    if (text.startsWith('-')) negative = true;
    text = text.slice(1);
  }
  text = text.replace(/[A-Za-z$€£¥\s]/g, '');
  if (!SHAPE.test(text)) return null;

  const [whole = '0', frac = ''] = text.replace(/,/g, '').split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}
