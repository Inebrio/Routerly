import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { QuotaConsumptionResponse } from '@routerly/shared';
import { QuotaConsumptionSection } from './QuotaConsumptionSection';

vi.mock('../api', () => ({ getQuotaConsumption: vi.fn() }));
// jsdom gives a chart no size: the section is tested on what it hands the shared chart.
const chart = vi.hoisted(() => ({ props: null as null | Record<string, any> }));
vi.mock('./charts', async (original) => ({
  ...await original<typeof import('./charts')>(),
  TimeSeriesChart: (props: Record<string, any>) => { chart.props = props; return <div data-testid="chart-plot" />; },
}));
import { getQuotaConsumption, type Router } from '../api';
const mockGet = vi.mocked(getQuotaConsumption);

const zero = { calls: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 0 };
const routers = [{ id: 'r1', name: 'Development', tokens: [{ id: 'tk1', labels: ['claude-code'] }] }] as unknown as Router[];
const row = (over: Partial<QuotaConsumptionResponse['rows'][number]> = {}) => ({
  ...zero, hour: '2026-12-05T10:00:00.000Z', routerId: 'r1', tokenId: 'tk1', calls: 3, inputTokens: 3000, cachedInputTokens: 900, cacheCreationInputTokens: 100, outputTokens: 600, ...over,
});
const noSeries: QuotaConsumptionResponse['series'] = { bucket: 'hour', points: [] };
const totalsOf = (rows: QuotaConsumptionResponse['rows']) => rows.reduce((sum, r) => ({
  calls: sum.calls + r.calls, inputTokens: sum.inputTokens + r.inputTokens, cachedInputTokens: sum.cachedInputTokens + r.cachedInputTokens,
  cacheCreationInputTokens: sum.cacheCreationInputTokens + r.cacheCreationInputTokens, outputTokens: sum.outputTokens + r.outputTokens,
  unknownTokenCalls: sum.unknownTokenCalls + r.unknownTokenCalls,
}), zero);
const body = (over: Partial<QuotaConsumptionResponse> = {}): QuotaConsumptionResponse => ({ rows: [], totals: totalsOf(over.rows ?? []), series: noSeries, unclassifiedCalls: 0, alerts: [], ...over });

function renderSection(props: Partial<Parameters<typeof QuotaConsumptionSection>[0]> = {}) {
  return render(<MemoryRouter><QuotaConsumptionSection resolveWindow={() => ({ from: '2026-12-01', to: '2026-12-05' })} routerIds={['r1']} tokenIds={[]}
    routers={routers} refreshKey={1} pollInterval={0} {...props} /></MemoryRouter>);
}

beforeEach(() => { mockGet.mockReset(); chart.props = null; });

describe('QuotaConsumptionSection (ROUT-1062)', () => {
  it('asks for the window and filters of the page and lists the hourly rows with router and token names', async () => {
    mockGet.mockResolvedValue(body({ rows: [row(), row({ tokenId: null, calls: 1, inputTokens: 10, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 })] }));
    renderSection();
    expect(mockGet).toHaveBeenCalledWith({ from: '2026-12-01', to: '2026-12-05', routerIds: ['r1'], tokenIds: [] });
    const table = await screen.findByRole('table');
    expect(within(table).getAllByText('Development')).toHaveLength(2);
    expect(within(table).getByText('claude-code')).toBeInTheDocument();
    expect(within(table).getByText('No token')).toBeInTheDocument();
    for (const n of ['3,000', '900', '100', '600']) expect(within(table).getByText(n)).toBeInTheDocument();
  });

  it('calls without a token count read n/a, never 0', async () => {
    mockGet.mockResolvedValue(body({ rows: [row({ calls: 1, unknownTokenCalls: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0 }), row({ hour: '2026-12-05T09:00:00.000Z', calls: 2, unknownTokenCalls: 1, inputTokens: 50 })] }));
    renderSection();
    const table = await screen.findByRole('table');
    expect(within(table).getAllByText('n/a')).toHaveLength(4);
    expect(within(table).getByText('50 (+1 n/a)')).toBeInTheDocument();
  });

  it('shows each alert with its state: over, unknown with the calls not measured, under, off', async () => {
    const alert = { enabled: true, tokensPerHour: 1000, hour: '2026-12-05T10:00:00.000Z', calls: 1, unknownTokenCalls: 0, unclassifiedCalls: 0 };
    mockGet.mockResolvedValue(body({
      alerts: [
        { ...alert, routerId: 'r1', tokens: 5000, state: 'high' },
        { ...alert, routerId: 'r2', tokens: null, unknownTokenCalls: 1, state: 'unknown' },
        { ...alert, routerId: 'r3', tokens: 10, state: 'ok' },
        { ...alert, routerId: 'r4', enabled: false, tokens: 0, state: 'off' },
      ],
    }));
    renderSection();
    const high = await screen.findByTestId('quota-alert-r1');
    expect(within(high).getByText('Over threshold')).toHaveClass('badge-error');
    expect(within(high).getByText('5,000')).toBeInTheDocument();
    expect(within(high).getByText('This hour, threshold 1,000')).toBeInTheDocument();
    const unknown = screen.getByTestId('quota-alert-r2');
    expect(within(unknown).getByText('Unknown')).toBeInTheDocument();
    expect(within(unknown).getByText('n/a')).toBeInTheDocument();
    expect(within(unknown).getByText('1 call without a token count')).toBeInTheDocument();
    expect(within(screen.getByTestId('quota-alert-r3')).getByText('Under threshold')).toBeInTheDocument();
    expect(within(screen.getByTestId('quota-alert-r4')).getByText('Off')).toBeInTheDocument();
    expect(screen.getByText('No calls on quota models in this window.')).toBeInTheDocument();
  });

  it('a read error is shown as an error, never as an empty window', async () => {
    mockGet.mockImplementation(async () => { throw new Error('Quota consumption could not be read'); });
    renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('the figures are unknown');
    expect(screen.queryByText('No calls on quota models in this window.')).toBeNull();
  });

  it('counts the calls of deleted models apart and pages a long list', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row({ hour: new Date(Date.UTC(2026, 11, 5, 23 - i)).toISOString() }));
    mockGet.mockResolvedValue(body({ rows, unclassifiedCalls: 2 }));
    renderSection();
    await screen.findByRole('table');
    expect(screen.getAllByRole('row')).toHaveLength(11);
    expect(screen.getByText('2 calls used a deleted model or connection: not in the sums.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getAllByRole('row')).toHaveLength(3);
  });
});

describe('QuotaConsumptionSection totals, chart and states (ROUT-1064)', () => {
  const point = (bucket: string, inputTokens: number | null, outputTokens: number | null) => ({ bucket, calls: 1, inputTokens, outputTokens, unknownTokenCalls: 0, unclassifiedCalls: 0 });

  it('shows the totals of the window as cards, without any alert configured', async () => {
    mockGet.mockResolvedValue(body({ rows: [row()] }));
    renderSection();
    const cards = await screen.findByTestId('quota-totals');
    expect(within(cards).getByText('Calls').closest('.stat-card')).toHaveTextContent('3');
    expect(within(cards).getByText('3.6k')).toBeInTheDocument();
    expect(within(cards).getByText('3.0k in · 600 out · 900 cached')).toBeInTheDocument();
    expect(within(cards).getByText('Cache write').closest('.stat-card')).toHaveTextContent('100');
  });

  it('hands the series of the service to the shared chart, gaps kept, times in UTC', async () => {
    mockGet.mockResolvedValue(body({ rows: [row()], series: { bucket: 'hour', points: [point('2026-12-05T09', null, null), point('2026-12-05T10', 3000, 600)] } }));
    renderSection();
    const box = await screen.findByTestId('quota-chart');
    expect(within(box).getByRole('heading', { name: 'Tokens per hour (UTC)' })).toBeInTheDocument();
    expect(chart.props!.data).toEqual([{ bucket: '2026-12-05T09', inputTokens: null, outputTokens: null }, { bucket: '2026-12-05T10', inputTokens: 3000, outputTokens: 600 }]);
    expect(chart.props!.series.map((s: { label: string }) => s.label)).toEqual(['Input', 'Output']);
    expect(chart.props!.formatTick('2026-12-05T10')).toBe('10:00 AM');
    expect(within(box).queryByText(/without a token count/)).toBeNull();
  });

  it('a series over days is titled by day', async () => {
    mockGet.mockResolvedValue(body({ rows: [row()], series: { bucket: 'day', points: [point('2026-12-04', 1, 1), point('2026-12-05', 2, 2)] } }));
    renderSection();
    expect(await screen.findByRole('heading', { name: 'Tokens per day (UTC)' })).toBeInTheDocument();
    expect(chart.props!.formatLabel('2026-12-04')).toBe('Dec 4');
  });

  it('partly measured: the value says what it leaves out, under the chart too', async () => {
    mockGet.mockResolvedValue(body({ rows: [row({ calls: 3, unknownTokenCalls: 1 })], series: { bucket: 'hour', points: [point('2026-12-05T10', 3000, 600)] } }));
    renderSection();
    expect(within(await screen.findByTestId('quota-totals')).getByText('1 call without a token count not included')).toBeInTheDocument();
    expect(screen.getByText('Calls without a token count: 1. They are not in the chart; a gap means nothing was measured.')).toBeInTheDocument();
  });

  it('nothing measured: n/a on the cards, never zero', async () => {
    mockGet.mockResolvedValue(body({ rows: [row({ calls: 1, unknownTokenCalls: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0 })] }));
    renderSection();
    const cards = await screen.findByTestId('quota-totals');
    expect(within(cards).getAllByText('n/a')).toHaveLength(2);
    expect(within(cards).queryByText(/0 in/)).toBeNull();
  });

  it('a measured zero is a zero', async () => {
    mockGet.mockResolvedValue(body({ rows: [row({ calls: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0 })] }));
    renderSection();
    const cards = await screen.findByTestId('quota-totals');
    expect(within(cards).queryByText('n/a')).toBeNull();
    expect(within(cards).getByText('0 in · 0 out')).toBeInTheDocument();
  });

  it('loading shows a spinner, no figure', () => {
    mockGet.mockReturnValue(new Promise(() => {}));
    renderSection();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByTestId('quota-totals')).toBeNull();
    expect(screen.queryByText('No calls on quota models in this window.')).toBeNull();
  });

  it('empty window: a note, no totals and no chart; the alert keeps its true zero and opens the router settings', async () => {
    mockGet.mockResolvedValue(body({ alerts: [{ routerId: 'r1', enabled: true, tokensPerHour: 1000, hour: '2026-12-05T10:00:00.000Z', calls: 0, tokens: 0, unknownTokenCalls: 0, unclassifiedCalls: 0, state: 'ok' }] }));
    renderSection();
    const card = await screen.findByTestId('quota-alert-r1');
    expect(card).toHaveAttribute('href', '/dashboard/routers/r1/general');
    expect(within(card).getByText('0')).toBeInTheDocument();
    expect(screen.getByText('No calls on quota models in this window.')).toBeInTheDocument();
    expect(screen.queryByTestId('quota-totals')).toBeNull();
    expect(screen.queryByTestId('quota-chart')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('only calls that cannot be classified: consumption unknown, never "no calls"', async () => {
    mockGet.mockResolvedValue(body({ unclassifiedCalls: 4, series: { bucket: 'hour', points: [point('2026-12-05T10', null, null)] } }));
    renderSection();
    expect(await screen.findByText('Consumption unknown. Calls that used a deleted model or connection: 4.')).toBeInTheDocument();
    expect(screen.queryByText('No calls on quota models in this window.')).toBeNull();
    expect(screen.queryByTestId('quota-totals')).toBeNull();
    expect(screen.queryByTestId('quota-chart')).toBeNull();
  });

  it('the hour column is UTC and what no longer exists carries the deleted badge, only when the service says so', async () => {
    mockGet.mockResolvedValue(body({ rows: [
      row({ hour: '2026-12-05T23:00:00.000Z', routerId: 'removed', tokenId: 'tk-gone', routerDeleted: true, tokenDeleted: true }),
      row({ tokenId: 'tk-unseen' }),
    ] }));
    renderSection();
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Hour (UTC)' })).toBeInTheDocument();
    expect(within(table).getByText('12/5/26, 11:00 PM')).toBeInTheDocument();
    const [, gone, unseen] = within(table).getAllByRole('row');
    expect(within(gone!).getAllByText('deleted')).toHaveLength(2);
    expect(within(gone!).getByText('removed')).toBeInTheDocument();
    // A token this caller cannot list is shown by id, not called deleted.
    expect(within(unseen!).getByText('tk-unseen')).toBeInTheDocument();
    expect(within(unseen!).queryByText('deleted')).toBeNull();
  });
});
