// Known sentences for the grade tool (scripts/readability.mjs). Each grade was worked out by hand with the
// Flesch-Kincaid formula: 0.39 x (words / sentences) + 11.8 x (syllables / words) - 15.59. The tool must be within 1.
// The syllable counts used by hand are in the comments.
import { describe, expect, it } from 'vitest';
import { gradeOf } from '../../scripts/readability.mjs';

const CASES: Array<{ text: string; hand: number; why: string }> = [
  // 9 words, 2 sentences, 10 syllables (happy = 2): 0.39 x 4.5 + 11.8 x 10/9 - 15.59 = -0.7
  { text: 'The cat sat on the mat. It was happy.', hand: -0.7, why: 'short words' },
  // 13 words, 1 sentence, 17 syllables (category = 4): 0.39 x 13 + 11.8 x 17/13 - 15.59 = 4.9
  { text: 'Money you do not spend in a category stays there for next month.', hand: 4.9, why: 'long word, silent e in there' },
  // 10 words, 1 sentence, 16 syllables (create = 2, account = 2): 0.39 x 10 + 11.8 x 1.6 - 15.59 = 7.2
  { text: 'Create a new account before you import your bank statements.', hand: 7.2, why: 'create is two syllables' },
  // 11 words, 1 sentence, 16 syllables (family = 3, boxes = 2, places = 2, tables = 2): 5.9
  { text: 'Your family can see boxes, places and tables on the page.', hand: 5.9, why: 'plural -es: boxes, places, tables' },
  // 12 words, 1 sentence, 12 syllables (every word is one syllable): 0.39 x 12 + 11.8 x 1 - 15.59 = 0.9
  { text: 'Please make a note of the date when you pay the bill.', hand: 0.9, why: 'silent e in make, note, date' },
  // 7 words, 1 sentence, 11 syllables (monthly = 2, payments = 2, income = 2): 5.7
  { text: 'Your monthly payments exceed your planned income.', hand: 5.7, why: '-ly, -ments, -ed silent in planned' },
  // 6 words, 2 sentences, 8 syllables (limit = 2, within = 2): 0.39 x 3 + 11.8 x 8/6 - 15.59 = 1.3
  { text: 'Set a limit. Stay within it.', hand: 1.3, why: 'two sentences' },
  // 8 words, 2 sentences, 9 syllables (reached = 1, saving = 2): 0.39 x 4 + 11.8 x 9/8 - 15.59 = -0.8
  { text: 'Your goal was reached. Thank you for saving.', hand: -0.8, why: '-ed after ch is silent' }
];

describe('readability calibration: known sentences, hand-computed grade within 1', () => {
  for (const { text, hand, why } of CASES) {
    it(`${why}: "${text}" is about ${hand}`, () => {
      expect(Math.abs(gradeOf(text).grade - hand)).toBeLessThanOrEqual(1);
    });
  }

  it('the example from the copy check: "Create a new account..." is about 7, not 6', () => {
    expect(gradeOf('Create a new account before you import your bank statements.').grade).toBeGreaterThan(6.5);
  });
});
