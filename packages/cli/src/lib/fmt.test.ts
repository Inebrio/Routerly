import { describe, it, expect } from 'vitest';
import { fmtUsd } from './fmt.js';

describe('fmtUsd', () => {
  it('trims float noise (ROUT-496)', () => expect(fmtUsd(0.1 + 0.2)).toBe('$0.3'));
  it('keeps small per-1K prices', () => expect(fmtUsd(0.000375)).toBe('$0.000375'));
  it('dash when missing', () => expect(fmtUsd(null)).toBe('-'));
  it('fixed digits on request', () => expect(fmtUsd(1, 2)).toBe('$1.00'));
  it('piccolo ma > 0 non diventa $0.000000', () => {
    expect(fmtUsd(1.4e-7, 6)).toBe('<$0.000001');
    expect(fmtUsd(4.9e-7, 6)).toBe('<$0.000001');
    expect(fmtUsd(1e-9)).toBe('<$0.000001');
  });
  it('zero, null e valori normali invariati', () => {
    expect(fmtUsd(0, 6)).toBe('$0.000000');
    expect(fmtUsd(null, 6)).toBe('-');
    expect(fmtUsd(5e-7, 6)).toBe('<$0.000001'); // toFixed(6) dà 0.000000
    expect(fmtUsd(1.5e-6, 6)).toBe('$0.000002');
    expect(fmtUsd(0.5)).toBe('$0.5');
    expect(fmtUsd(0)).toBe('$0');
  });
});
