import { describe, expect, it } from 'vitest';
import { quotaRemainingShare } from './index.js';

describe('quotaRemainingShare', () => {
  it('is the part of the window still free', () => {
    expect(quotaRemainingShare({ kind: 'session', limit: 100, remaining: 25 })).toBe(0.25);
  });
  it('is unknown without a ceiling, never zero', () => {
    expect(quotaRemainingShare({ kind: 'weekly', limit: 0, remaining: 0 })).toBeNull();
  });
  it('reads a prepaid balance with no ceiling as used up', () => {
    expect(quotaRemainingShare({ kind: 'balance', limit: 0, remaining: 0 })).toBe(0);
  });
});
