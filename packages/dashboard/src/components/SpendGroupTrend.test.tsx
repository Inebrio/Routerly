import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { SpendGroupDashboard, SpendGroupPace, SpendGroupBreakdownRow, UsageAggregateFigures } from '@routerly/shared';
import { SpendGroupTrend } from './SpendGroupTrend';
import type { SpendGroup } from '../api';

vi.mock('../api', () => ({ getSpendGroupDashboard: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));
// jsdom has no layout, recharts would draw nothing: record what the chart is asked to draw.
vi.mock('./charts', () => ({
  seriesColor: () => '#000',
  TimeSeriesChart: ({ series, data }: { series: { label: string }[]; data: unknown[] }) =>
    <div data-testid="chart" data-points={data.length}>{series.map(s => s.label).join('|')}</div>,
}));

import { getSpendGroupDashboard } from '../api';
import { useAuth } from '../AuthContext';
const mockGet = vi.mocked(getSpendGroupDashboard);

const fig = (over: Partial<UsageAggregateFigures> = {}): UsageAggregateFigures => ({
  calls: 6, errors: 0, inputTokens: 100, outputTokens: 20, cachedInputTokens: null, cacheCreationInputTokens: null, unknownCacheCalls: 0,
  unknownTokenCalls: 0, latencyMedianMs: 100, latencyP95Ms: 200, cost: 0.5, unpricedCalls: 0, unknownCostCalls: 0, subscriptionCalls: 0, subscriptionOnly: false, ...over,
});
const row = (key: string | null, over: Partial<SpendGroupBreakdownRow> = {}): SpendGroupBreakdownRow => ({ ...fig(), key, share: 0.5, ...over });
const pace = (over: Partial<SpendGroupPace> = {}): SpendGroupPace => ({
  status: 'on_track', elapsedFraction: 0.5, projected: 8, projectedFraction: 0.8, exhaustsAt: null, ...over,
});
const at = (d: number) => `2026-12-${String(d).padStart(2, '0')}T00:00:00.000Z`;

function body(over: Partial<SpendGroupDashboard> = {}, p: Partial<SpendGroupPace> = {}): SpendGroupDashboard {
  return {
    group: { id: 'g1', name: 'Acme', path: ['Acme'], routerIds: ['r1'], childIds: [] },
    limits: [{ index: 0, kind: 'fixed', metric: 'calls', window: 'monthly', value: 10, current: 4, remaining: 6, resetsAt: at(31), windowStart: at(1), usedFraction: 0.4, calls: 4, pace: pace(p) }],
    selectedLimit: 0,
    window: { since: at(1), until: at(31) },
    series: { metric: 'calls', bucket: 'day', limitValue: 10, points: [{ at: at(1), value: 0 }, { at: at(2), value: 4 }], projection: { at: at(31), value: 8 } },
    totals: fig(),
    breakdown: { byRouter: [row('r1', { label: 'Router One' })], byModel: [row('openai/gpt', { label: 'openai/gpt' })], byToken: [row(null)], byGroup: [] },
    scoped: false,
    ...over,
  };
}
const noLimits = (over: Partial<SpendGroupDashboard> = {}) => body({
  limits: [], selectedLimit: null, series: { metric: 'cost', bucket: 'day', limitValue: null, points: [{ at: at(1), value: 0.5 }], projection: null }, ...over,
});

const calls = (value: number) => ({ metric: 'calls', windowType: 'period', period: 'monthly', value });
const group = (over: Partial<SpendGroup> = {}): SpendGroup => ({
  id: 'g1', name: 'Acme', routerIds: ['r1'], limits: [calls(10)], usage: [{ metric: 'calls', window: 'monthly', value: 10, current: 4, remaining: 6 }], createdAt: at(1), ...over,
} as SpendGroup);

function setAuth(...perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
const view = (g = group(), hasRouters = true) =>
  render(<MemoryRouter><SpendGroupTrend group={g} hasRouters={hasRouters} /></MemoryRouter>);
const card = (label: string) => screen.getByText(label, { selector: '.stat-label' }).closest('.stat-card') as HTMLElement;

beforeEach(() => {
  mockGet.mockReset();
  mockGet.mockResolvedValue(body());
  localStorage.clear();
  setAuth('spend-groups:read', 'spend-groups:manage', 'router:read', 'report:read');
});

describe('SpendGroupTrend (ROUT-1395)', () => {
  it('without a limit, the total spend says how many calls have no known cost (RLY-776)', async () => {
    mockGet.mockResolvedValue(noLimits({ totals: fig({ cost: 0.5, unknownCostCalls: 2 }) }));
    view(group({ limits: [], usage: [] }));
    expect(await screen.findByText(/\(\+2 n\/a\)/)).toBeInTheDocument();
  });

  it('shows a spinner, then used, remaining, reset, pace and the chart of the first limit', async () => {
    view();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(await screen.findByTestId('chart')).toHaveTextContent('Consumption|Limit|Projection');
    expect(mockGet).toHaveBeenCalledWith('g1', { limit: 0 });
    expect(card('Used')).toHaveTextContent('4 of 10');
    expect(card('Used')).toHaveTextContent('40% of the limit');
    expect(card('Remaining')).toHaveTextContent('6');
    expect(card('Resets')).not.toHaveTextContent('—');
    expect(card('Pace')).toHaveTextContent('On track');
    expect(card('Pace')).toHaveTextContent('Estimate at reset: 8 (80%)');
    expect(screen.queryByRole('radiogroup', { name: 'Limit' })).toBeNull();
  });

  it('rounds an estimate of calls or tokens: there is no fraction of a call', async () => {
    mockGet.mockResolvedValue(body({}, { projected: 8.395, projectedFraction: 0.8395 }));
    view();
    await screen.findByTestId('chart');
    expect(card('Pace')).toHaveTextContent('Estimate at reset: 8 (84%)');
  });

  it('a rolling window shows no reset time, even when the service says when calls leave it', async () => {
    const limit = { ...body().limits[0]!, kind: 'rolling' as const, resetsAt: at(11), pace: pace({ status: 'unknown', reason: 'rolling_window', projected: null }) };
    mockGet.mockResolvedValue(body({ limits: [limit] }));
    view();
    await screen.findByTestId('chart');
    expect(card('Resets').querySelector('.stat-value')).toHaveTextContent('—');
    expect(card('Resets')).toHaveTextContent('Rolling window');
  });

  it('over pace says when it runs out; a reached limit says so', async () => {
    mockGet.mockResolvedValue(body({}, { status: 'over_pace', projected: 20, projectedFraction: 2, exhaustsAt: at(15) }));
    const over = view();
    await screen.findByTestId('chart');
    expect(card('Pace')).toHaveTextContent('Over pace');
    expect(card('Pace')).toHaveTextContent(/runs out .*Dec/);
    over.unmount();
    mockGet.mockResolvedValue(body({}, { status: 'reached' }));
    view();
    await screen.findByTestId('chart');
    expect(card('Pace')).toHaveTextContent('Limit reached');
  });

  it.each([
    ['rolling_window', 'A rolling window never resets'],
    ['no_active_session', 'No session is running'],
    ['too_little_data', 'Too little data'],
    ['not_measured', 'This limit is not measured'],
  ] as const)('unknown pace (%s) gives the reason', async (reason, text) => {
    mockGet.mockResolvedValue(body({}, { status: 'unknown', reason, projected: null, projectedFraction: null }));
    view();
    await screen.findByTestId('chart');
    expect(card('Pace')).toHaveTextContent('Not estimated');
    expect(card('Pace')).toHaveTextContent(text);
  });

  it('switching the limit asks for that one; a reached limit is named in its label', async () => {
    const g = group({ limits: [calls(10), calls(5)], usage: [{ metric: 'calls', window: 'monthly', value: 10, current: 4, remaining: 6 }, { metric: 'calls', window: 'monthly', value: 5, current: 5, remaining: 0 }] } as Partial<SpendGroup>);
    view(g);
    const choice = screen.getByRole('radiogroup', { name: 'Limit' });
    expect(within(choice).getAllByRole('radio')[1]!.textContent).toMatch(/Limit reached/);
    await userEvent.click(within(choice).getAllByRole('radio')[1]!);
    expect(mockGet).toHaveBeenLastCalledWith('g1', { limit: 1 });
  });

  it('a late answer of a superseded request is ignored', async () => {
    const g = group({ limits: [calls(10), calls(5)] } as Partial<SpendGroup>);
    let late!: (d: SpendGroupDashboard) => void;
    mockGet.mockReturnValueOnce(new Promise(r => { late = r; }));
    mockGet.mockResolvedValueOnce(body({}, { status: 'reached' }));
    view(g);
    await userEvent.click(screen.getAllByRole('radio')[1]!);
    await screen.findByTestId('chart');
    late(body({}, { status: 'on_track' }));
    await waitFor(() => expect(card('Pace')).toHaveTextContent('Limit reached'));
    expect(card('Pace')).not.toHaveTextContent('On track');
  });

  it('shows the service error and retries', async () => {
    mockGet.mockRejectedValueOnce(new Error('Usage could not be read'));
    view();
    expect(await screen.findByRole('alert')).toHaveTextContent('Usage could not be read');
    expect(screen.queryByText('Used', { selector: '.stat-label' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('chart')).toBeInTheDocument();
  });

  it('without limits: the period picker, spend and calls, and no from/to for this month', async () => {
    mockGet.mockResolvedValue(noLimits());
    view(group({ limits: [], usage: [] }));
    await screen.findByTestId('chart');
    expect(mockGet).toHaveBeenCalledWith('g1', {});
    expect(screen.getByRole('button', { name: /This month/ })).toBeInTheDocument();
    expect(card('Spend')).toHaveTextContent('$0.5');
    expect(card('Calls')).toHaveTextContent('6');
    expect(screen.getByText('No limits: this group blocks nothing')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /This month/ }));
    await userEvent.click(screen.getByText('Yesterday'));
    expect(mockGet).toHaveBeenLastCalledWith('g1', { from: expect.any(String), to: expect.any(String) });
  });

  it('an empty window keeps the cards and says there is no call', async () => {
    mockGet.mockResolvedValue(body({ totals: fig({ calls: 0, cost: null }), series: { metric: 'calls', bucket: 'day', limitValue: 10, points: [{ at: at(1), value: 0 }], projection: null } }));
    view();
    expect(await screen.findByText('No calls in this window')).toBeInTheDocument();
    expect(card('Used')).toBeInTheDocument();
    expect(screen.queryByTestId('chart')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a group without routers invites to edit only who can manage', async () => {
    const empty = body({ totals: fig({ calls: 0 }), series: null, window: null });
    mockGet.mockResolvedValue(empty);
    const first = view(group({ routerIds: [] }), false);
    expect(await screen.findByText('This group has no routers')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute('href', '/dashboard/spend-groups/g1/edit');
    first.unmount();
    setAuth('spend-groups:read');
    view(group({ routerIds: [] }), false);
    await screen.findByText('This group has no routers');
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
  });

  it('ranks by share, never shows the id of what is gone, and names the permission for tokens', async () => {
    mockGet.mockResolvedValue(body({
      group: { id: 'g1', name: 'Acme', path: ['Acme'], routerIds: ['r1'], childIds: ['g2'] },
      breakdown: {
        byRouter: [row('r9', { deleted: true, share: 0.1 }), row('r1', { label: 'Router One', share: 0.9 })],
        byModel: [row('openai/old', { label: 'openai/old', deleted: true })],
        byTokenRequires: 'report:read',
        byGroup: [row('g2', { label: 'Team A' }), row('g1', { label: 'Acme', direct: true })],
      },
    }));
    view();
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByRole('link', { name: 'Router One' })).toHaveAttribute('href', '/dashboard/routers/r1');
    expect(rows[1]!).toHaveTextContent('Removed router');
    expect(rows[1]!).toHaveTextContent('deleted');
    expect(table).not.toHaveTextContent('r9');
    await userEvent.click(screen.getByRole('radio', { name: 'Model' }));
    expect(screen.getByRole('table')).toHaveTextContent('openai/olddeleted');
    await userEvent.click(screen.getByRole('radio', { name: 'Token' }));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText(/report:read/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Groups' }));
    expect(screen.getByRole('link', { name: 'Team A' })).toHaveAttribute('href', '/dashboard/spend-groups/g2');
    expect(screen.getByRole('table')).toHaveTextContent('Direct routers');
  });

  it('no Groups view without sub-groups, no router link without router:read, removed token without id', async () => {
    setAuth('spend-groups:read');
    mockGet.mockResolvedValue(body({ breakdown: { byRouter: [row('r1', { label: 'Router One' })], byModel: [], byToken: [row('tk9', { deleted: true })], byGroup: [] } }));
    view();
    await screen.findByRole('table');
    expect(screen.queryByRole('radio', { name: 'Groups' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Router One' })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: 'Token' }));
    expect(screen.getByRole('table')).toHaveTextContent('Removed token');
    expect(screen.getByRole('table')).not.toHaveTextContent('tk9');
  });

  it('a scoped reader is told the figures below count only their routers', async () => {
    mockGet.mockResolvedValue(body({ scoped: true }));
    view();
    expect(await screen.findByText(/only the routers you can see/)).toBeInTheDocument();
  });

  it('a subscription-only cost limit says included, unpriced calls are counted as n/a', async () => {
    const limit = { ...body().limits[0]!, metric: 'cost' as const, value: 50, current: 0, remaining: 50, usedFraction: 0 };
    mockGet.mockResolvedValue(body({ limits: [limit], totals: fig({ cost: 0, subscriptionOnly: true, subscriptionCalls: 6 }) }));
    const first = view();
    await screen.findByTestId('chart');
    expect(card('Used')).toHaveTextContent('Included in the subscription');
    first.unmount();
    mockGet.mockResolvedValue(body({ limits: [limit], totals: fig({ unpricedCalls: 2 }) }));
    view();
    await screen.findByTestId('chart');
    expect(card('Used')).toHaveTextContent('+2 n/a');
  });
});
