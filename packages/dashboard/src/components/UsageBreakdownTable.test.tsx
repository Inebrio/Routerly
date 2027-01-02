import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { UsageBreakdownTable, type UsageBreakdownRow } from './UsageBreakdownTable';

const row = (key: string, share?: number | null): UsageBreakdownRow => ({
  key, calls: 1, errors: 0, inputTokens: 1, outputTokens: 1, cachedInputTokens: null, cacheCreationInputTokens: null, unknownCacheCalls: 0,
  unknownTokenCalls: 0, latencyMedianMs: 1, latencyP95Ms: 1, cost: 0.1, unpricedCalls: 0, unknownCostCalls: 0, subscriptionCalls: 0, subscriptionOnly: false,
  ...(share === undefined ? {} : { share }),
});
const table = (rows: UsageBreakdownRow[], showShare: boolean) =>
  render(<UsageBreakdownTable rows={rows} nameHeader="Router" name={r => r.key} showShare={showShare} page={1} onPage={() => {}} />);

describe('UsageBreakdownTable (ROUT-1395)', () => {
  it('shows the share column with a percentage, n/a when unknown', () => {
    table([row('a', 0.415), row('b', null)], true);
    expect(screen.getByRole('columnheader', { name: 'Share' })).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByText('41.5%')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('n/a')).toBeInTheDocument();
  });

  it('has no share column unless asked', () => {
    table([row('a', 0.5)], false);
    expect(screen.queryByRole('columnheader', { name: 'Share' })).toBeNull();
    expect(screen.getAllByRole('columnheader')).toHaveLength(6);
  });

  it('a partial cost says how many calls it leaves out (RLY-776)', () => {
    table([{ ...row('a'), unknownCostCalls: 2 }], false);
    const cells = within(screen.getAllByRole('row')[1]!).getAllByRole('cell');
    expect(cells.some(c => /^\$0\.1\d* \(\+2 n\/a\)$/.test(c.textContent ?? ''))).toBe(true);
  });

  it('pages the rows ten at a time', () => {
    table(Array.from({ length: 11 }, (_, i) => row(`k${i}`)), false);
    expect(screen.getAllByRole('row')).toHaveLength(11);
  });
});
