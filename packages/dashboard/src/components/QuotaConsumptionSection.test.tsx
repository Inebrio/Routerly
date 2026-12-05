import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { QuotaConsumptionResponse } from '@routerly/shared';
import { QuotaConsumptionSection } from './QuotaConsumptionSection';

vi.mock('../api', () => ({ getQuotaConsumption: vi.fn() }));
import { getQuotaConsumption, type Router } from '../api';
const mockGet = vi.mocked(getQuotaConsumption);

const zero = { calls: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 0 };
const routers = [{ id: 'r1', name: 'Development', tokens: [{ id: 'tk1', labels: ['claude-code'] }] }] as unknown as Router[];
const row = (over: Partial<QuotaConsumptionResponse['rows'][number]> = {}) => ({
  ...zero, hour: '2026-12-05T10:00:00.000Z', routerId: 'r1', tokenId: 'tk1', calls: 3, inputTokens: 3000, cachedInputTokens: 900, cacheCreationInputTokens: 100, outputTokens: 600, ...over,
});
const body = (over: Partial<QuotaConsumptionResponse> = {}): QuotaConsumptionResponse => ({ rows: [], totals: zero, unclassifiedCalls: 0, alerts: [], ...over });

function renderSection(props: Partial<Parameters<typeof QuotaConsumptionSection>[0]> = {}) {
  return render(<QuotaConsumptionSection resolveWindow={() => ({ from: '2026-12-01', to: '2026-12-05' })} routerIds={['r1']} tokenIds={[]}
    routers={routers} refreshKey={1} pollInterval={0} {...props} />);
}

beforeEach(() => { mockGet.mockReset(); });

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
