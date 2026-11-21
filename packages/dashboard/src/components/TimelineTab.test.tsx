import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { TimelineTab, type TimelineTabProps } from './TimelineTab';

vi.mock('../api', () => ({ getTimeline: vi.fn() }));
vi.mock('./DateRangePicker', () => ({ RECENT_PRESETS: [] }));
import { getTimeline } from '../api';

const ev = (o: Record<string, unknown>) => ({
  id: 'e', timestamp: '2024-06-02T10:00:00Z', kind: 'attempt', outcome: 'success', durationMs: 120, cost: 0.002, ...o,
});
function makeData(groups: unknown[] = defaultGroups()) {
  return {
    groups,
    totals: { groups: groups.length, events: 4, cost: null, eventsByKind: {} },
    pagination: { page: 1, pageSize: 25, totalRecords: groups.length, totalPages: 1 },
  };
}
function defaultGroups() {
  return [
    {
      id: 'tr1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:02Z', durationMs: 2000, routerId: 'r1',
      outcome: 'success', attempts: 2, fallback: true, correlated: true, cost: null,
      events: [
        ev({ id: 'e1', attempt: 1, outcome: 'error', errorMessage: 'upstream 500', cost: null, modelId: 'openai/gpt-4o', recordId: 'rec1' }),
        ev({ id: 'e2', attempt: 2, final: true, modelId: 'anthropic/claude', ttftMs: 80, recordId: 'rec2' }),
      ],
    },
    {
      id: 'u1', startedAt: '2024-06-01T10:00:00Z', endedAt: '2024-06-01T10:00:00Z', durationMs: 5, outcome: 'blocked',
      attempts: 0, fallback: false, correlated: false, cost: null,
      events: [ev({ id: 'm1', kind: 'mcp', name: 'list_models', outcome: 'blocked', blockedBy: 'perm', cost: null })],
    },
  ];
}
const baseProps: TimelineTabProps = {
  dateRange: { from: '2024-06-01', to: '2024-06-30', label: 'This month' }, routerIds: [], tokenIds: [], sessionId: '', endUserId: '',
  kind: 'all', outcome: 'all', routerNames: { r1: 'Main router' }, refreshKey: 0,
};
const renderPage = (o: Partial<TimelineTabProps> = {}) => render(<MemoryRouter><TimelineTab {...baseProps} {...o} /></MemoryRouter>);

beforeEach(() => {
  vi.mocked(getTimeline).mockReset();
});

describe('TimelineTab', () => {
  it('renders groups with router name, fallback and not-correlated markers, null cost as an em dash', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('timeline-group')).toHaveLength(2));
    expect(screen.getByText('Main router')).toBeTruthy();
    expect(screen.getByText('2 attempts')).toBeTruthy();
    expect(screen.getByText('Fallback')).toBeTruthy();
    expect(screen.getByText('Not correlated')).toBeTruthy();
    for (const c of screen.getAllByTestId('group-cost')) expect(c.textContent).toBe('—');
  });

  it('counts only model requests and names MCP calls in the collapsed row (ROUT-588)', async () => {
    const data = makeData();
    data.totals = { groups: 2, requests: 1, events: 3, cost: null, eventsByKind: { attempt: 2, mcp: 1 } } as never;
    vi.mocked(getTimeline).mockResolvedValue(data as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const requests = screen.getByText('Requests').parentElement!;
    expect(within(requests).getByText('1')).toBeTruthy();
    expect(within(requests).getByText('1 MCP / proxy call not counted')).toBeTruthy();
    const mcpRow = screen.getAllByTestId('timeline-group')[1]!;
    expect(within(mcpRow).getByText('MCP')).toBeTruthy();
    expect(within(mcpRow).getByText('list_models')).toBeTruthy();
  });

  it('flags a request whose client dropped the stream (ROUT-563)', async () => {
    const groups = defaultGroups();
    vi.mocked(getTimeline).mockResolvedValue(makeData([{ ...groups[0], clientAborted: true }]) as never);
    renderPage();
    await waitFor(() => expect(screen.getByTestId('group-aborted')).toBeTruthy());
    expect(screen.getByTestId('group-aborted').textContent).toBe('Client disconnected');
  });

  it('expands a group into events with error, blockedBy, TTFT and usage links; unknown event cost is an em dash', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    expect(screen.queryAllByTestId('timeline-event')).toHaveLength(0);
    const groups = screen.getAllByTestId('timeline-group');
    await userEvent.click(within(groups[0]!).getByRole('button', { name: 'Show events' }));
    const events = screen.getAllByTestId('timeline-event');
    expect(events).toHaveLength(2);
    expect(within(events[0]!).getByText('upstream 500')).toBeTruthy();
    expect(within(events[0]!).getByTestId('event-cost').textContent).toBe('—');
    expect(within(events[1]!).getByTestId('event-cost').textContent).toBe('$0.002');
    expect(within(events[1]!).getByText(/TTFT 80 ms/)).toBeTruthy();
    expect(within(events[1]!).getByRole('link', { name: 'Open usage record' }).getAttribute('href')).toBe('/dashboard/usage/rec2');
    await userEvent.click(within(groups[1]!).getByRole('button', { name: 'Show events' }));
    expect(screen.getByText(/Blocked by perm/)).toBeTruthy();
  });

  it('the COST card reads "—" when the total is unknown, and names the unpriced calls when partial (ROUT-778)', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    const { unmount } = renderPage();
    const card = async () => (await screen.findByText('Cost')).closest('.stat-card') as HTMLElement;
    await waitFor(async () => expect((await card()).querySelector('.stat-value')?.textContent).toBe('—'));
    unmount();
    const d = makeData();
    vi.mocked(getTimeline).mockResolvedValue({ ...d, totals: { ...d.totals, cost: 0.5, unpricedCalls: 2 } } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('2 calls without a price not included')).toBeTruthy());
  });

  it('sends the shared filters from the page: lists for routers and tokens, trimmed ids, kind and outcome', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage({ routerIds: ['r1', 'r2'], tokenIds: ['t1'], sessionId: ' s1 ', endUserId: 'u1', kind: 'mcp', outcome: 'blocked' });
    await waitFor(() => expect(vi.mocked(getTimeline).mock.lastCall![0]).toMatchObject({
      routerIds: ['r1', 'r2'], tokenIds: ['t1'], sessionId: 's1', endUserId: 'u1', kind: 'mcp', outcome: 'blocked', page: 1,
    }));
  });

  it('refetches when the page refresh key changes', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    const { rerender } = renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const n = vi.mocked(getTimeline).mock.calls.length;
    rerender(<MemoryRouter><TimelineTab {...baseProps} refreshKey={1} /></MemoryRouter>);
    await waitFor(() => expect(vi.mocked(getTimeline).mock.calls.length).toBeGreaterThan(n));
  });

  it('shows the empty state', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData([]) as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('No requests match these filters.')).toBeTruthy());
  });

  it('shows the real error message', async () => {
    vi.mocked(getTimeline).mockRejectedValue(new Error('boom'));
    renderPage();
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
  });
});
