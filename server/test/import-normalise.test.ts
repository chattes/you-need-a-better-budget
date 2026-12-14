import { describe, expect, it } from 'vitest';
import { normalisePayee } from '../../shared/payee.ts';
import { parseAmountToCents } from '../../shared/money-parse.ts';
import { matchRule } from '../../shared/rule-match.ts';

describe('normalisePayee (plan 8.2 step 4)', () => {
  it('lowercases, drops #numbers, *codes, card masks and long digit runs, collapses spaces', () => {
    expect(normalisePayee('COFFEE SHOP #1234  TORONTO')).toBe('coffee shop toronto');
    expect(normalisePayee('GROCERY MART *TRX 5566')).toBe('grocery mart');
    expect(normalisePayee('PHONE CO XXXX1234')).toBe('phone co');
    expect(normalisePayee('  Acme   Corp  ')).toBe('acme corp');
  });

  it('keeps short digit runs (up to 3) that are part of a name', () => {
    expect(normalisePayee('STORE 24 HOUR')).toBe('store 24 hour');
  });

  it('empty and symbols-only input gives an empty string, not a crash', () => {
    expect(normalisePayee('')).toBe('');
    expect(normalisePayee('***')).toBe('');
  });
});

describe('parseAmountToCents (bank text to integer cents)', () => {
  it.each([
    ['1,234.56', 123456],
    ['-12.34', -1234],
    ['(12.34)', -1234],
    ['$12.34', 1234],
    ['12.34-', -1234],
    ['12.34 DR', -1234],
    ['12.34 CR', 1234],
    ['1234.5', 123450],
    ['+7', 700],
    ['−12.34', -1234],
    ['12 CAD', 1200],
  ])('%s -> %i', (text, cents) => {
    expect(parseAmountToCents(text)).toBe(cents);
  });

  it.each(['', 'abc', '1.234,56', '12.345', '1..2', '--5'])('%s is not an amount (null)', (text) => {
    expect(parseAmountToCents(text)).toBeNull();
  });
});

describe('matchRule (same as the browser rules store)', () => {
  const rules = [
    { id: 'a', merchant_pattern: 'grocery', category_id: 'food' },
    { id: 'b', merchant_pattern: 'grocery mart', category_id: 'groceries' },
    { id: 'c', merchant_pattern: 'Coffee', category_id: 'cafe' },
  ];

  it('case-insensitive substring; longest pattern wins', () => {
    expect(matchRule('GROCERY MART 12', rules)?.id).toBe('b');
    expect(matchRule('grocery corner', rules)?.id).toBe('a');
    expect(matchRule('COFFEE HOUSE', rules)?.id).toBe('c');
  });

  it('no match and empty text give null', () => {
    expect(matchRule('gas station', rules)).toBeNull();
    expect(matchRule('   ', rules)).toBeNull();
  });
});
