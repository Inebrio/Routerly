import { describe, it, expect } from 'vitest';
import { fmtUsd } from './fmt.js';

describe('fmtUsd', () => {
  it('piccolo ma > 0 non diventa $0.000000', () => {
    expect(fmtUsd(1.4e-7, 6)).toBe('<$0.000001');
    expect(fmtUsd(4.9e-7, 6)).toBe('<$0.000001');
  });
  it('zero, null e valori normali invariati', () => {
    expect(fmtUsd(0, 6)).toBe('$0.000000');
    expect(fmtUsd(null, 6)).toBe('-');
    expect(fmtUsd(5e-7, 6)).toBe('<$0.000001'); // toFixed(6) dà 0.000000
    expect(fmtUsd(1.5e-6, 6)).toBe('$0.000002');
    expect(fmtUsd(0.5)).toBe('$0.5');
  });
});
