// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkFiles, formatSize, isAllowedName, isPdf, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from '$lib/components/import/files';
import { COPY } from '$lib/components/import/copy';

const f = (name: string, size = 10) => ({ name, size });

describe('checkFiles', () => {
  it('accepts CSV, OFX, QFX and PDF in any letter case', () => {
    expect(checkFiles([f('a.CSV'), f('b.ofx'), f('c.qfx'), f('d.pdf')])).toBeNull();
    expect(isAllowedName('e.xlsx')).toBe(false);
  });

  it('refuses an empty list, too many files, and a wrong type with a plain message', () => {
    expect(checkFiles([])).toBe(COPY.noFiles);
    expect(checkFiles(Array.from({ length: MAX_FILES + 1 }, (_, i) => f(`${i}.csv`)))).toBe(COPY.tooManyFiles);
    expect(checkFiles([f('notes.txt')])).toBe(COPY.fileTypeWrong);
  });

  it('checks the 10 MB per file limit and the 25 MB total limit', () => {
    expect(checkFiles([f('big.csv', MAX_FILE_BYTES + 1)])).toBe(COPY.fileTooBig);
    const three = [f('a.csv', MAX_FILE_BYTES), f('b.csv', MAX_FILE_BYTES), f('c.csv', MAX_FILE_BYTES)];
    expect(checkFiles(three)).toBe(COPY.totalTooBig);
    expect(MAX_TOTAL_BYTES).toBe(25 * 1024 * 1024);
  });
});

describe('formatSize and isPdf', () => {
  it('shows bytes, KB and MB', () => {
    expect(formatSize(12)).toBe('12 B');
    expect(formatSize(2048)).toBe('2 KB');
    expect(formatSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('knows a PDF by its extension', () => {
    expect(isPdf('Statement.PDF')).toBe(true);
    expect(isPdf('a.csv')).toBe(false);
  });
});
