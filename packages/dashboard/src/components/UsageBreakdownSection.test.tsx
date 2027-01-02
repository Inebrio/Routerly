import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UsageAggregateFigures, UsageAggregateResponse, UsageAggregateRow } from '@routerly/shared';
import { UsageBreakdownSection } from './UsageBreakdownSection';

vi.mock('../api', () => ({ getUsageAggregate: vi.fn() }));
import { getUsageAggregate, type Router } from '../api';
const mockGet = vi.mocked(getUsageAggregate);

const fig = (over: Partial<UsageAggregateFigures> = {}): UsageAggregateFigures => ({
  calls: 10, errors: 1, inputTokens: 1000, outputTokens: 200, cachedInputTokens: null, cacheCreationInputTokens: null, unknownCacheCalls: 0,
  unknownTokenCalls: 0, latencyMedianMs: 100, latencyP95Ms: 200, cost: 0.5, unpricedCalls: 0, unknownCostCalls: 0, subscriptionCalls: 0, subscriptionOnly: false, ...over,
});
const row = (key: string | null, over: Partial<UsageAggregateRow> = {}): UsageAggregateRow => ({ ...fig(), key, ...over });
const body = (rows: UsageAggregateRow[], over: Partial<UsageAggregateResponse> = {}): UsageAggregateResponse => ({
  groupBy: 'token', window: { from: 'a', to: 'b' }, totals: fig(), rows, ...over,
});
const routers = [{ id: 'r1', name: 'Development', tokens: [{ id: 'tk1', labels: ['claude-code'] }] }] as unknown as Router[];

function renderSection(props: Partial<Parameters<typeof UsageBreakdownSection>[0]> = {}) {
  return render(<UsageBreakdownSection view="token" onView={() => {}} compare={false} onCompare={() => {}}
    resolveWindow={() => ({ from: '2026-12-01', to: '2026-12-05' })} filters={{ routerIds: ['r1'] }} routers={routers} deletedModelIds={[]}
    refreshKey={1} pollInterval={0} {...props}><div data-testid="model-table" /></UsageBreakdownSection>);
}

beforeEach(() => mockGet.mockReset());

describe('UsageBreakdownSection (ROUT-1101)', () => {
  it('model view without comparison shows the ranking of the page and asks nothing', () => {
    renderSection({ view: 'model' });
    expect(screen.getByTestId('model-table')).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('token view asks the aggregate with the page window and filters; labels, no token, removed token', async () => {
    mockGet.mockResolvedValue(body([row('tk1'), row(null), row('gone')]));
    renderSection();
    expect(mockGet).toHaveBeenCalledWith('token', { routerIds: ['r1'], from: '2026-12-01', to: '2026-12-05', compare: false });
    const table = await screen.findByRole('table');
    expect(within(table).getByText('claude-code')).toBeInTheDocument();
    expect(within(table).getByText('No token')).toBeInTheDocument();
    expect(within(table).getByText('Removed token')).toBeInTheDocument();
    expect(within(table).queryByText('gone')).toBeNull();
  });

  it('unknown stays n/a: tokens, cost, previous period without calls', async () => {
    mockGet.mockResolvedValue(body([row('tk1', {
      unknownTokenCalls: 10, cost: null, unpricedCalls: 10, unknownCostCalls: 10, previous: fig({ calls: 0, inputTokens: 0, outputTokens: 0, cost: null }),
    })], { totals: { ...fig(), previous: fig({ calls: 0 }) } }));
    renderSection({ compare: true });
    expect(mockGet).toHaveBeenCalledWith('token', expect.objectContaining({ compare: true }));
    const table = await screen.findByRole('table');
    const cells = within(within(table).getAllByRole('row')[1]!).getAllByRole('cell');
    expect(cells[3]!.textContent).toBe('n/a');
    expect(cells[5]!.textContent).toBe('n/a');
    expect(cells[1]!.textContent).toBe('10n/a'); // 10 calls, previous 0: no percentage
    expect(screen.getByText(/no calls in the previous period/i)).toBeInTheDocument();
  });

  it('shows the change against the previous period', async () => {
    mockGet.mockResolvedValue(body([row('tk1', { calls: 15, previous: fig({ calls: 10 }), cost: 0.5 })]));
    renderSection({ compare: true });
    expect(await screen.findByText('+50%')).toBeInTheDocument();
  });

  it('comparison is off and disabled for a window without a start', () => {
    mockGet.mockResolvedValue(body([]));
    renderSection({ compare: true, resolveWindow: () => ({}) });
    expect(screen.getByTestId('breakdown-compare')).toBeDisabled();
    expect(mockGet).toHaveBeenCalledWith('token', expect.not.objectContaining({ compare: true }));
  });

  it('a read error is shown, never zeros; empty has its own text; switching view calls back', async () => {
    mockGet.mockRejectedValueOnce(new Error('boom'));
    const onView = vi.fn();
    const { unmount } = renderSection({ onView });
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    await userEvent.click(screen.getByTestId('breakdown-router'));
    expect(onView).toHaveBeenCalledWith('router');
    unmount();
    mockGet.mockResolvedValue(body([]));
    renderSection();
    expect(await screen.findByText(/no calls/i)).toBeInTheDocument();
  });

  it('paginates ten rows per page', async () => {
    mockGet.mockResolvedValue(body(Array.from({ length: 12 }, (_, i) => row(`m${i}`)), { groupBy: 'model' }));
    renderSection({ view: 'model', compare: true });
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(11);
    await userEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(3);
  });
});
