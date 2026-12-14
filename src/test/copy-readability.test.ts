// Plain-words check for every user-facing string we own (plan 10 copy pass). Grade 7 or below for strings of
// six words or more. The grade is computed by scripts/readability.mjs. Placeholders are filled with sample values.
// The modules are read as whole namespaces, so a new exported copy object is checked without a list to update.
import { describe, expect, it } from 'vitest';
import { checkString, gradeOf, MAX_GRADE, wordsOf } from '../../scripts/readability.mjs';
import * as IMPORT_COPY from '$lib/components/import/copy';
import * as CHAT_COPY from '$lib/components/chat/copy';
import * as DASHBOARD_COPY from '$lib/components/dashboard/copy';
import * as LAYOUT_COPY from '$lib/components/layout/copy';
import * as SETTINGS_COPY from '$lib/components/settings/copy';
import * as GLOSSARY_MODULE from '$lib/components/ui/glossary';
import * as PRIVACY_COPY from '../routes/privacy-copy';
import * as PLAIN_SUMMARY from '$lib/domain/plain-summary';

/** Sample values for the {placeholders}. Any name not listed gets the word "Groceries". */
const SAMPLE: Record<string, string> = {
  amount: '$1,234.00',
  name: 'Groceries',
  count: '3',
  percent: '40',
  model: 'claude-haiku-5-5',
  ms: '300',
  last4: '1234',
  done: '2',
  total: '4',
  date: 'Dec 13, 2026',
  pulled: '2',
  pushed: '1',
  entity: 'transaction',
  id: 'abc12345',
  reason: 'The date is not valid',
  reasons: 'The date is not valid'
};

function flat(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => flat(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => flat(v, out));
  return out;
}

function filled(template: string): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => SAMPLE[key] ?? 'Groceries');
}

/** Every copy module in the app, by name. Functions in a module are skipped by flat(). */
const MODULES: Array<[string, Record<string, unknown>]> = [
  ['import/copy', IMPORT_COPY],
  ['chat/copy', CHAT_COPY],
  ['dashboard/copy', DASHBOARD_COPY],
  ['layout/copy', LAYOUT_COPY],
  ['settings/copy', SETTINGS_COPY],
  ['ui/glossary', GLOSSARY_MODULE],
  ['routes/privacy-copy', PRIVACY_COPY],
  ['domain/plain-summary', PLAIN_SUMMARY]
];

describe('plain words (grade 7 or below, strings of 6 words or more)', () => {
  for (const [label, mod] of MODULES) {
    const strings = flat(Object.values(mod));

    it(`${label}: exports copy to check`, () => {
      expect(strings.length).toBeGreaterThan(0);
    });

    it(`${label}: every string passes`, () => {
      const failures = strings
        .map((s) => ({ s, r: checkString(filled(s), MAX_GRADE) }))
        .filter(({ r }) => !r.pass)
        .map(({ s, r }) => `${r.grade} ${s}`);
      expect(failures).toEqual([]);
    });
  }

  it('technical words are not counted', () => {
    expect(wordsOf('Import OFX, CSV or PDF files at https://openrouter.ai/api/v1.')).toEqual(['Import', 'or', 'files', 'at']);
  });

  it('the grade tool itself: a short plain line is easy, a long dense one is not', () => {
    expect(gradeOf('The cat sat on the mat. It was happy.').grade).toBeLessThan(3);
    expect(
      gradeOf(
        'Consequently, the administrative reconciliation of heterogeneous transactional records necessitates verification.'
      ).grade
    ).toBeGreaterThan(MAX_GRADE);
  });
});
