import { describe, expect, it } from 'vitest';
import { decideMerge } from '../sync/lww.ts';

const STORED = { updated_at: '2026-01-10T12:00:00.000Z' };

describe('decideMerge (last write wins)', () => {
  it('applies when no row is stored', () => {
    expect(decideMerge(undefined, '2026-01-01T00:00:00.000Z')).toBe('apply');
  });

  it('applies a strictly newer change', () => {
    expect(decideMerge(STORED, '2026-01-10T12:00:01.000Z')).toBe('apply');
  });

  it('skips an equal timestamp (first write wins on the server)', () => {
    expect(decideMerge(STORED, '2026-01-10T12:00:00.000Z')).toBe('skip');
  });

  it('skips an older change', () => {
    expect(decideMerge(STORED, '2026-01-10T11:59:59.000Z')).toBe('skip');
  });

  it('compares real times, not text, so fractional digits do not matter', () => {
    expect(decideMerge({ updated_at: '2026-01-10T12:00:00.500Z' }, '2026-01-10T12:00:00.600Z')).toBe('apply');
    expect(decideMerge({ updated_at: '2026-01-10T12:00:00.500Z' }, '2026-01-10T12:00:00.400Z')).toBe('skip');
  });
});
