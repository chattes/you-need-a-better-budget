// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { friendlyWarning, friendlyWarnings } from '$lib/components/import/warnings';
import { COPY } from '$lib/components/import/copy';

describe('friendlyWarning', () => {
  it('turns known server sentences into plain text', () => {
    expect(friendlyWarning('PDF needs an AI key. Add one in Settings to read PDF statements.')).toBe(
      'PDF files need an AI key. Add one in Settings.',
    );
    expect(friendlyWarning('Card file: amounts were flipped so purchases are negative. Check the signs.')).toMatch(/Card amounts were flipped/);
    expect(friendlyWarning('This period overlaps an earlier import for the same account. Duplicates are marked.')).toMatch(/already in your budget/);
  });

  it('maps the PDF no-text reason', () => {
    expect(friendlyWarning('pdf_no_text: The PDF has no text layer. Scanned PDFs are not supported.')).toMatch(/Scanned PDFs/);
  });

  it('maps file rejection reasons from the sniff step', () => {
    expect(friendlyWarning('Only .csv, .ofx, .qfx and .pdf files are accepted.')).toBe(COPY.fileTypeWrong);
    expect(friendlyWarning('File is not a valid PDF.')).toBe('This file is not a valid PDF.');
  });

  it('keeps the count line for skipped rows, in plain words', () => {
    expect(friendlyWarning('Skipped: 2 rows with no readable date.')).toBe('We skipped some lines. 2 rows with no readable date.');
  });

  it('falls back to one generic line for anything unknown, never the raw text', () => {
    const out = friendlyWarning('Some brand new server text nobody mapped yet');
    expect(out).toBe('Check this file. Something may be off.');
    expect(friendlyWarning('')).toBe('Check this file. Something may be off.');
  });
});

describe('friendlyWarnings', () => {
  it('removes repeated lines after mapping', () => {
    const out = friendlyWarnings(['Something new.', 'Another new one.', 'Something new.']);
    expect(out).toEqual(['Check this file. Something may be off.']);
  });
});
