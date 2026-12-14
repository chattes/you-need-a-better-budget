// The money-word glossary (plan 10). Every definition is short and plain, and every page term has a definition.
import { describe, expect, it } from 'vitest';
import { GLOSSARY, PAGE_TERMS, glossaryTerms } from '$lib/components/ui/glossary';
import { gradeOf, MAX_GRADE } from '../../scripts/readability.mjs';

describe('glossary', () => {
  it('every definition is 25 words or fewer', () => {
    for (const [term, def] of Object.entries(GLOSSARY)) {
      const words = def.split(/\s+/).filter(Boolean).length;
      expect(words, term).toBeLessThanOrEqual(25);
    }
  });

  it('every definition reads at grade 7 or below', () => {
    for (const [term, def] of Object.entries(GLOSSARY)) {
      expect(gradeOf(def).grade, term).toBeLessThanOrEqual(MAX_GRADE);
    }
  });

  it('every term used on a page exists in the glossary', () => {
    const known = new Set(glossaryTerms());
    for (const [page, terms] of Object.entries(PAGE_TERMS)) {
      for (const term of terms) {
        expect(known.has(term), `${page}: ${term}`).toBe(true);
      }
    }
  });

  it('has no empty definitions', () => {
    for (const def of Object.values(GLOSSARY)) expect(def.trim().length).toBeGreaterThan(0);
  });
});
