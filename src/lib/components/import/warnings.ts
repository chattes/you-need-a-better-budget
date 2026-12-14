// Turns the server's plain English warnings (and rejection reasons) into grade 6 text.
// The server sends no codes, so each known sentence is matched by a pattern.
// Anything unknown gets one generic line. The raw text is never shown.
import { COPY } from './copy';

const RULES: Array<{ test: RegExp; text: string }> = [
  { test: /pages were not read/, text: 'Some pages were not read. The PDF text is too long to read in full.' },
  { test: /pdf_no_text|no text layer/i, text: 'This PDF has no text we can read. Scanned PDFs are not supported.' },
  { test: /PDF needs an AI key/i, text: COPY.pdfNeedsAi + '. Add one in Settings.' },
  { test: /PDF could not be opened/i, text: 'This PDF could not be opened.' },
  { test: /AI could not read this PDF/i, text: 'The AI could not read this PDF. Try again later.' },
  { test: /AI limit reached/i, text: 'The AI limit was reached. Part of this PDF was not read.' },
  { test: /statement is long/i, text: 'This statement is long. Only the first part was read.' },
  { test: /AI reply for part/i, text: 'Part of the AI reply could not be read. Those rows were skipped.' },
  { test: /overlaps an earlier import/i, text: 'You already imported this account for some of these dates. Matches are marked as already in your budget.' },
  { test: /Slash dates were read as MM\/DD/i, text: 'Dates like 03/04 could be March 4 or April 3. We read them as month first. Check the dates.' },
  { test: /Dates use both day-first and month-first/i, text: 'Some dates did not fit one format. Those rows were dropped.' },
  { test: /amounts were flipped/i, text: 'Card amounts were flipped so purchases show as spending. Check the signs.' },
  { test: /All amounts are positive/i, text: 'All amounts are positive. Check that spending is negative.' },
  { test: /do not add up to the statement total/i, text: 'The rows do not add up to the statement total. Check the rows.' },
  { test: /No header row/i, text: 'No header row was found. Bank CSV files need one.' },
  { test: /line\(s\) above the header row/i, text: 'Some lines above the header were ignored.' },
  { test: /not an OFX statement/i, text: 'This file is not an OFX statement.' },
  { test: /No transactions \(STMTTRN\)/i, text: 'No transactions were found in this file.' },
  { test: /^The file is empty/i, text: 'This file is empty.' },
  { test: /Only \.csv, \.ofx, \.qfx and \.pdf/i, text: COPY.fileTypeWrong },
  { test: /not a valid PDF/i, text: 'This file is not a valid PDF.' },
  { test: /binary data/i, text: 'This file is not plain text. Export it as CSV or OFX.' },
];

/** Field names the server may use in a message. Any of these in a message means it is for developers, not users. */
const FIELD_NAME = /\b[a-z]+(?:_[a-z]+)+\b/;

/**
 * Plain text for an error message from the server. Known field names get a plain sentence.
 * Any other message with a field name gets the generic line. A plain sentence passes through unchanged.
 */
export function plainServerMessage(raw: string): string {
  const text = raw.trim();
  if (text === '') return COPY.genericError;
  if (/default_account_id/.test(text)) return COPY.pickAccountFirst;
  if (/category_id/.test(text)) return COPY.pickCategoryAgain;
  if (FIELD_NAME.test(text)) return COPY.genericError;
  return text;
}

const GENERIC = 'Check this file. Something may be off.';

/** Friendly text for one warning or rejection reason. */
export function friendlyWarning(raw: string): string {
  const text = raw.trim();
  if (text === '') return GENERIC;
  if (/^Skipped: /.test(text)) {
    // The server already wrote a plain count line ("Skipped: 2 rows with no readable date.").
    return text.replace(/^Skipped: /, 'We skipped some lines. ');
  }
  for (const rule of RULES) {
    if (rule.test.test(text)) return rule.text;
  }
  return GENERIC;
}

/** Friendly text for a list. Duplicate lines are removed. */
export function friendlyWarnings(raw: string[]): string[] {
  return [...new Set(raw.map(friendlyWarning))];
}
