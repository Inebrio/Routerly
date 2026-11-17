import { describe, it, expect } from 'vitest';
import { fmtUsd } from './fmt.js';

describe('fmtUsd', () => {
  it('trims float noise (ROUT-496)', () => expect(fmtUsd(0.1 + 0.2)).toBe('$0.3'));
  it('keeps small per-1K prices', () => expect(fmtUsd(0.000375)).toBe('$0.000375'));
  it('dash when missing', () => expect(fmtUsd(null)).toBe('-'));
  it('fixed digits on request', () => expect(fmtUsd(1, 2)).toBe('$1.00'));
});
