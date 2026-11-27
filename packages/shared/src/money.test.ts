import { describe, it, expect } from 'vitest';
import { formatBudgetUsd } from './money.js';

describe('formatBudgetUsd', () => {
  it('shows zero as $0.00 and a real tiny spend as non-zero', () => {
    expect(formatBudgetUsd(0)).toBe('$0.00');
    expect(formatBudgetUsd(0.000046)).toBe('$0.000046');
    expect(formatBudgetUsd(0.0000001)).toBe('<$0.000001');
  });

  it('uses two to four decimals from one cent up', () => {
    expect(formatBudgetUsd(0.5)).toBe('$0.50');
    expect(formatBudgetUsd(0.01)).toBe('$0.01');
    expect(formatBudgetUsd(12.345678)).toBe('$12.3457');
    expect(formatBudgetUsd(1165.8)).toBe('$1165.80');
  });
});
