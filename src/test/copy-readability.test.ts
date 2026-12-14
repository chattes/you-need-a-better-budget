// Plain-words check for every user-facing string we own (plan 10 copy pass). Grade 7 or below for strings of
// six words or more. The grade is computed by scripts/readability.mjs. Placeholders are filled with sample values.
import { describe, expect, it } from 'vitest';
import { checkString, gradeOf, MAX_GRADE, MIN_WORDS, wordsOf } from '../../scripts/readability.mjs';
import { COPY as IMPORT_COPY } from '$lib/components/import/copy';
import { COPY as CHAT_COPY } from '$lib/components/chat/copy';
import { SUMMARY_COPY } from '$lib/components/dashboard/copy';
import { FIRST_RUN_COPY } from '$lib/components/layout/copy';
import { AI_COPY, SERVER_COPY } from '$lib/components/settings/copy';
import { GLOSSARY } from '$lib/components/ui/glossary';
import { PRIVACY_AI_PARAGRAPHS } from '../routes/privacy-copy';
import { PLAIN_COPY } from '$lib/domain/plain-summary';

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

const SOURCES: Array<[string, string[]]> = [
  ['import/copy', flat(IMPORT_COPY)],
  ['chat/copy', flat(CHAT_COPY)],
  ['dashboard summary copy', flat(SUMMARY_COPY)],
  ['first-run copy', flat(FIRST_RUN_COPY)],
  ['AI settings copy', flat(AI_COPY)],
  ['Server settings copy', flat(SERVER_COPY)],
  ['privacy AI text', flat(PRIVACY_AI_PARAGRAPHS)],
  ['summary sentences (no AI)', flat(PLAIN_COPY)],
  ['glossary definitions', flat(GLOSSARY)]
];

describe('plain words (grade 7 or below, strings of 6 words or more)', () => {
  for (const [label, strings] of SOURCES) {
    it(`${label}: every string passes`, () => {
      const failures = strings
        .map((s) => ({ s, r: checkString(filled(s), MAX_GRADE) }))
        .filter(({ r }) => !r.pass)
        .map(({ s, r }) => `${r.grade} ${s}`);
      expect(failures).toEqual([]);
    });
  }

  it('the threshold and the short-string exemption are the agreed values', () => {
    expect(MAX_GRADE).toBe(7);
    expect(MIN_WORDS).toBe(6);
  });

  it('the grade tool itself: a short plain line is easy, a long dense one is not', () => {
    expect(gradeOf('The cat sat on the mat. It was happy.').grade).toBeLessThan(3);
    expect(
      gradeOf(
        'Consequently, the administrative reconciliation of heterogeneous transactional records necessitates verification.'
      ).grade
    ).toBeGreaterThan(MAX_GRADE);
  });

  it('technical words are not counted', () => {
    expect(wordsOf('Import OFX, CSV or PDF files at https://openrouter.ai/api/v1.')).toEqual(['Import', 'or', 'files', 'at']);
  });
});
