export const MAX_GRADE: number;
export const MIN_WORDS: number;
export const ALLOWED_TERMS: Set<string>;
export function wordsOf(text: string): string[];
export function syllablesOf(word: string): number;
export function gradeOf(text: string): { grade: number; words: number; sentences: number; syllables: number };
export function checkString(
  text: string,
  max?: number
): { text: string; grade: number; words: number; sentences: number; syllables: number; exempt: boolean; pass: boolean };
