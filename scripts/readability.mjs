/* global console, process */
// Plain-words check (Flesch-Kincaid grade level). Used by src/test/copy-readability.test.ts and by hand.
// Grade = 0.39 x (words / sentences) + 11.8 x (syllables / words) - 15.59.
// Syllables come from a simple vowel-group heuristic, so the grade is an estimate, not an exact score.
// Words in ALLOWED_TERMS are left out of the count: they are product or file names that must stay as they are.
// Strings with fewer than MIN_WORDS words are exempt (a short label cannot be graded well).
//
// CLI: node scripts/readability.mjs [--max 7] "First string" "Second string"
// Prints one line per string: grade, word count, pass or FAIL. Exits 1 when any string above MAX_GRADE fails.

import { pathToFileURL } from 'node:url';

export const MAX_GRADE = 7;
export const MIN_WORDS = 6;

/** Technical words that must stay. They are left out of the grade. Keep this list short. */
export const ALLOWED_TERMS = new Set([
  'ofx',
  'qfx',
  'csv',
  'pdf',
  'api',
  'ai',
  'sqlite',
  'json',
  'cad',
  'usd',
  'iban',
  'fitid',
  'ynbb',
  'aes',
  'http',
  'https',
  'url',
  'ocr',
  'pdfs',
  'csvs',
  'ofxs'
]);

/**
 * Words the rules below count wrong. Common ones only. Counts are hand-checked.
 * create/created: the "ea" is two sounds. uses: the final "es" is silent here.
 */
export const SYLLABLE_EXCEPTIONS = new Map([
  ['create', 2],
  ['creates', 2],
  ['created', 3],
  ['creating', 3],
  ['area', 3],
  ['idea', 3],
  ['real', 2],
  ['uses', 1]
]);

/** Splits text into word tokens. A token is kept when it has letters and is not an allowed term. */
export function wordsOf(text) {
  return text
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}$]+|[^\p{L}\p{N}$]+$/gu, ''))
    .filter((t) => /\p{L}/u.test(t))
    // Links, file paths, model ids and anything with a digit are not plain words.
    .filter((t) => !/[/:@_\d]|\.\w/.test(t))
    .filter((t) => !ALLOWED_TERMS.has(t.toLowerCase()));
}

/**
 * Syllable count for one English word, by vowel groups with a few spelling rules. Never less than 1.
 *  - Silent e at the end (make, home, page): one less. Not -le (table, little): that e is spoken.
 *  - Silent -es (makes, lives, gives): one less. Spoken after s, x, z, ch, sh, c, g, or consonant + l
 *    (boxes, places, pages, tables).
 *  - Silent -ed (helped, stopped, called): one less. Spoken after t or d (wanted, needed).
 *  - Words in SYLLABLE_EXCEPTIONS use their listed count.
 */
export function syllablesOf(word) {
  const plain = word.toLowerCase().replace(/[^a-z]/g, '');
  if (plain.length === 0) return 0;
  if (plain.length <= 3) return 1;
  if (SYLLABLE_EXCEPTIONS.has(plain)) return SYLLABLE_EXCEPTIONS.get(plain);
  const w = plain.replace(/^y/, '');
  let n = (w.match(/[aeiouy]+/g) ?? []).length;
  if (/[^aeiouyl]e$/.test(w)) n -= 1;
  if (/[^aeiouy]es$/.test(w) && !/(?:[sxz]|[cs]h|[cg]|[^aeiouy]l)es$/.test(w)) n -= 1;
  if (/[^aeiouytd]ed$/.test(w)) n -= 1;
  return Math.max(1, n);
}

/** Flesch-Kincaid grade of one string, with the counts it used. */
export function gradeOf(text) {
  const words = wordsOf(text);
  const sentences = text
    .split(/[.!?]+(?:\s|$)/)
    .map((s) => s.trim())
    .filter((s) => /\p{L}/u.test(s)).length;
  const syllables = words.reduce((sum, w) => sum + syllablesOf(w), 0);
  if (words.length === 0) return { grade: 0, words: 0, sentences: 0, syllables: 0 };
  const sentenceCount = Math.max(1, sentences);
  const grade = 0.39 * (words.length / sentenceCount) + 11.8 * (syllables / words.length) - 15.59;
  return { grade: Math.round(grade * 10) / 10, words: words.length, sentences: sentenceCount, syllables };
}

/** Checks one string. Exempt (pass) when it has fewer than MIN_WORDS words. */
export function checkString(text, max = MAX_GRADE) {
  const r = gradeOf(text);
  const exempt = r.words < MIN_WORDS;
  return { text, ...r, exempt, pass: exempt || r.grade <= max };
}

function main(argv) {
  let max = MAX_GRADE;
  const strings = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max') {
      max = Number(argv[++i]);
      if (!Number.isFinite(max)) {
        console.error('--max needs a number');
        return 2;
      }
    } else {
      strings.push(argv[i]);
    }
  }
  if (strings.length === 0) {
    console.error('usage: node scripts/readability.mjs [--max 7] "text" ...');
    return 2;
  }
  let failed = 0;
  for (const s of strings) {
    const r = checkString(s, max);
    const status = r.exempt ? 'exempt' : r.pass ? 'pass' : 'FAIL';
    if (!r.pass) failed++;
    console.log(`${r.grade.toFixed(1).padStart(5)}  words=${r.words}  ${status}  ${s}`);
  }
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
