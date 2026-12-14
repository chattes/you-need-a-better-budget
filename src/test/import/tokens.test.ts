// The "AI used X of Y tokens" line on the sort and review screens. Numbers get commas (1,200 not 1200).
import { describe, expect, it } from 'vitest';
import { aiUsedLine, formatTokens } from '$lib/components/import/tokens';

describe('formatTokens', () => {
  it('puts commas every three digits', () => {
    expect(formatTokens(1200)).toBe('1,200');
    expect(formatTokens(400000)).toBe('400,000');
    expect(formatTokens(1000000)).toBe('1,000,000');
  });
  it('leaves small numbers alone and rounds', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1200.4)).toBe('1,200');
  });
});

describe('aiUsedLine', () => {
  it('reads "AI used 1,200 of 400,000 tokens"', () => {
    expect(aiUsedLine(1200, 400000)).toBe('AI used 1,200 of 400,000 tokens');
  });
  it('shows 0 used before the first AI call', () => {
    expect(aiUsedLine(0, 400000)).toBe('AI used 0 of 400,000 tokens');
  });
});
