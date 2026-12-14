// Review table and commit show a readable payee name. Matching keys stay lowercase (normalisePayee).
import { describe, expect, it } from 'vitest';
import { displayPayee, normalisePayee, payeeNameFor } from '../../../shared/payee.ts';

describe('displayPayee', () => {
  it('title-cases all-caps text', () => {
    expect(displayPayee('GROCERY MART SYNTH')).toBe('Grocery Mart Synth');
  });

  it('title-cases all-lowercase text', () => {
    expect(displayPayee('grocery mart synth')).toBe('Grocery Mart Synth');
  });

  it('keeps mixed case as typed', () => {
    expect(displayPayee("McDonald's Coffee")).toBe("McDonald's Coffee");
    expect(displayPayee('  Starbucks   Store  ')).toBe('Starbucks Store');
  });

  it('leaves text without letters alone', () => {
    expect(displayPayee('1234 *5678')).toBe('1234 *5678');
  });
});

describe('payeeNameFor', () => {
  it('shows the readable original when the user did not edit the payee', () => {
    const raw = 'GROCERY MART SYNTH';
    expect(payeeNameFor(raw, normalisePayee(raw))).toBe('Grocery Mart Synth');
  });

  it('shows the user edit when the payee was changed', () => {
    expect(payeeNameFor('GROCERY MART SYNTH', 'corner store')).toBe('Corner Store');
  });

  it('keeps the matching key lowercase whatever the display casing is', () => {
    expect(normalisePayee('GROCERY MART SYNTH')).toBe('grocery mart synth');
    expect(normalisePayee('Grocery Mart Synth')).toBe('grocery mart synth');
  });
});
