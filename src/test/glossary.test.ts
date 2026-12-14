// The money-word glossary (plan 10). Checks use the real sources: every <Jargon term="..."> in the app is read
// from the .svelte and .ts files, not from a list typed here.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GLOSSARY } from '$lib/components/ui/glossary';
import { gradeOf, MAX_GRADE } from '../../scripts/readability.mjs';

const SRC = fileURLToPath(new URL('..', import.meta.url));

/** Every .svelte and .ts file under src/, except the tests. */
function appFiles(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (relative(SRC, full) !== 'test') out.push(...appFiles(full));
    } else if (/\.(svelte|ts)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Terms used in markup: <Jargon term="APR" /> or <Jargon term={'APR'} />. Maps each term to the files using it. */
function usedTerms(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const pattern = /<Jargon\s+term=(?:"([^"]+)"|\{\s*'([^']+)'\s*\})/g;
  for (const file of appFiles()) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const term = (match[1] ?? match[2]) as string;
      found.set(term, [...(found.get(term) ?? []), relative(SRC, file).split(sep).join('/')]);
    }
  }
  return found;
}

/**
 * Glossary terms with no tooltip in the app yet. Each one needs a reason. A term used in markup must not be listed here.
 */
const NOT_YET = 'No Jargon tooltip on a page yet. Kept so the glossary and the summary wording stay in step.';
const RESERVED: Record<string, string> = {
  Budgeted: NOT_YET,
  Available: NOT_YET,
  Rollover: NOT_YET,
  'Set aside': NOT_YET,
  Remaining: NOT_YET,
  Funds: NOT_YET,
  Cadence: NOT_YET,
  Transfer: NOT_YET,
  Reimbursement: NOT_YET,
  Cleared: NOT_YET,
  Payee: NOT_YET,
  'Minimum payment': NOT_YET,
  'Category group': NOT_YET,
  'Goal target': NOT_YET
};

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

  it('has no empty definitions', () => {
    for (const def of Object.values(GLOSSARY)) expect(def.trim().length).toBeGreaterThan(0);
  });

  it('the scan finds the real uses (guards the scan itself)', () => {
    const used = usedTerms();
    expect([...used.keys()]).toEqual(expect.arrayContaining(['APR', 'Left to budget', 'Net worth', 'Assets', 'Liabilities']));
    expect(used.get('Net worth')?.some((f) => f === 'routes/NetWorthPage.svelte')).toBe(true);
  });

  it('every term used in the app exists in the glossary', () => {
    for (const term of usedTerms().keys()) {
      expect(GLOSSARY, term).toHaveProperty([term]);
    }
  });

  it('every glossary term is used in the app, or is reserved with a reason', () => {
    const used = usedTerms();
    for (const term of Object.keys(GLOSSARY)) {
      const reason = RESERVED[term];
      expect(used.has(term) || Boolean(reason), `${term} is unused and has no reason`).toBe(true);
    }
  });

  it('a reserved term is not in use (remove it from RESERVED when a tooltip is added)', () => {
    const used = usedTerms();
    for (const term of Object.keys(RESERVED)) {
      expect(used.has(term), `${term} is in use, remove it from RESERVED`).toBe(false);
      expect(GLOSSARY, term).toHaveProperty([term]);
    }
  });
});
