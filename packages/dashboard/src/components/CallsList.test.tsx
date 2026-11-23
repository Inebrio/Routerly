import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { CallsList, stageOf, type CallsListProps } from './CallsList';

vi.mock('../api', () => ({ getTimeline: vi.fn(), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn() }));
vi.mock('./UsageRecordDetail', () => ({ UsageRecordDetail: ({ record }: { record: { id: string } }) => <div>detail of {record.id}</div> }));
vi.mock('./DateRangePicker', () => ({ RECENT_PRESETS: [] }));
import { getTimeline, getTrace, getUsageRecord, streamTraces } from '../api';

const ev = (o: Record<string, unknown>) => ({
  id: 'e', timestamp: '2024-06-02T10:00:00Z', kind: 'attempt', outcome: 'success', durationMs: 120, cost: 0.002, ...o,
});
function makeData(groups: unknown[] = defaultGroups()) {
  return {
    groups,
    inFlight: [] as unknown[],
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
const baseProps: CallsListProps = {
  dateRange: { from: '2024-06-01', to: '2024-06-30', label: 'This month' }, routerIds: [], tokenIds: [], sessionId: '', endUserId: '',
  modelIds: [], requestType: 'all', tag: '', kind: 'all', outcome: 'all', routerNames: { r1: 'Main router' }, routers: [], live: false, refreshKey: 0,
};
const renderPage = (o: Partial<CallsListProps> = {}) => render(<MemoryRouter><CallsList {...baseProps} {...o} /></MemoryRouter>);

beforeEach(() => {
  vi.mocked(getTimeline).mockReset();
  vi.mocked(streamTraces).mockReset();
  vi.mocked(streamTraces).mockResolvedValue(() => {});
});

describe('CallsList', () => {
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

  it('an attempt whose provider reported no tokens reads n/a, not 0 in / 0 out (ROUT-663)', async () => {
    const groups = defaultGroups();
    groups[0]!.events = [ev({ id: 'w1', attempt: 1, final: true, modelId: 'web/claude', recordId: 'rw', inputTokens: 0, outputTokens: 0, tokensUnknown: true })];
    vi.mocked(getTimeline).mockResolvedValue(makeData(groups) as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    await userEvent.click(within(screen.getAllByTestId('timeline-group')[0]!).getByRole('button', { name: 'Show events' }));
    const row = screen.getAllByTestId('timeline-event')[0]!;
    expect(within(row).getByText(/n\/a/)).toBeTruthy();
    expect(row.textContent).not.toMatch(/0 in/);
  });

  it('names an MCP call in the collapsed row, not only once expanded (ROUT-588)', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const [modelRow, mcpRow] = screen.getAllByTestId('timeline-group');
    expect(within(modelRow!).queryByTestId('group-kind')).toBeNull();
    expect(within(mcpRow!).getByTestId('group-kind').textContent).toBe('MCP');
    expect(within(mcpRow!).getByText('list_models')).toBeTruthy();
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

  it('sends the shared filters from the page: lists for routers and tokens, trimmed ids, kind and outcome', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage({ routerIds: ['r1', 'r2'], tokenIds: ['t1'], sessionId: ' s1 ', endUserId: 'u1', kind: 'mcp', outcome: 'blocked', modelIds: ['m1'], requestType: 'chat', tag: ' k=v ' });
    await waitFor(() => expect(vi.mocked(getTimeline).mock.lastCall![0]).toMatchObject({
      routerIds: ['r1', 'r2'], tokenIds: ['t1'], sessionId: 's1', endUserId: 'u1', kind: 'mcp', outcome: 'blocked', modelIds: ['m1'], requestType: 'chat', tag: 'k=v', page: 1,
    }));
  });

  it('refetches when the page refresh key changes', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    const { rerender } = renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const n = vi.mocked(getTimeline).mock.calls.length;
    rerender(<MemoryRouter><CallsList {...baseProps} refreshKey={1} /></MemoryRouter>);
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

  const pending = (o: Record<string, unknown> = {}) => ({
    traceId: 'live1', routerId: 'r1', timestamp: '2024-06-02T10:00:05Z', elapsedMs: 40, modelId: 'openai/gpt-4o', attempts: 1, stage: 'model:request',
    routing: { models: ['openai/gpt-4o', 'anthropic/claude'] }, ...o,
  });

  it('shows a request in progress above the finished ones, distinct from a final outcome (ROUT-846)', async () => {
    vi.mocked(getTimeline).mockResolvedValue({ ...makeData(), inFlight: [pending()] } as never);
    renderPage();
    const card = await screen.findByTestId('timeline-inflight');
    expect(within(card).getByTestId('inflight-badge').textContent).toBe('In progress');
    expect(within(card).getByTestId('inflight-stage').textContent).toBe('Attempt 1 sent');
    expect(within(card).getByText('openai/gpt-4o')).toBeTruthy();
    expect(within(card).getByText('Then: anthropic/claude')).toBeTruthy();
    expect(screen.getAllByTestId('timeline-group')).toHaveLength(2);
  });

  it('opening an in-progress request reads its trace so far', async () => {
    vi.mocked(getTimeline).mockResolvedValue({ ...makeData(), inFlight: [pending()] } as never);
    vi.mocked(getTrace).mockResolvedValue({ trace: [] });
    renderPage();
    await userEvent.click(within(await screen.findByTestId('timeline-inflight')).getByRole('button', { name: 'Show events' }));
    await waitFor(() => expect(vi.mocked(getTrace)).toHaveBeenCalledWith('live1'));
    expect(await screen.findByText('No steps recorded yet.')).toBeTruthy();
  });

  it('opens the detail of one call in the same page', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    vi.mocked(getUsageRecord).mockResolvedValue({ id: 'rec1' } as never);
    renderPage();
    await userEvent.click(within((await screen.findAllByTestId('timeline-group'))[0]!).getByRole('button', { name: 'Show events' }));
    await userEvent.click(screen.getAllByTestId('event-detail-toggle')[0]!);
    expect(await screen.findByText('detail of rec1')).toBeTruthy();
    expect(vi.mocked(getUsageRecord)).toHaveBeenCalledWith('rec1');
  });

  it('live: a burst of trace steps is served by one refresh; no spinner, no remount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let push: () => void = () => {};
      vi.mocked(streamTraces).mockImplementation(async (_q, onEvent) => { push = () => onEvent({} as never); return () => {}; });
      vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
      renderPage({ live: true });
      await screen.findAllByTestId('timeline-group');
      const n = vi.mocked(getTimeline).mock.calls.length;
      for (let i = 0; i < 50; i++) push();
      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.mocked(getTimeline).mock.calls.length).toBe(n + 1);
      expect(document.querySelector('.spinner')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('a request opened while in progress stays open when it finishes, on the detail of its last call (ROUT-846 return 1)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let push: () => void = () => {};
      vi.mocked(streamTraces).mockImplementation(async (_q, onEvent) => { push = () => onEvent({} as never); return () => {}; });
      vi.mocked(getTrace).mockResolvedValue({ trace: [] });
      vi.mocked(getUsageRecord).mockResolvedValue({ id: 'rec2' } as never);
      const finished = { ...defaultGroups()[0]!, id: 'live1' };
      vi.mocked(getTimeline).mockResolvedValue({ ...makeData([]), inFlight: [pending()] } as never);
      renderPage({ live: true });
      await userEvent.click(within(await screen.findByTestId('timeline-inflight')).getByRole('button', { name: 'Show events' }));
      await screen.findByTestId('inflight-detail');
      vi.mocked(getTimeline).mockResolvedValue(makeData([finished]) as never);
      push();
      await vi.advanceTimersByTimeAsync(1000);
      const group = await screen.findByTestId('timeline-group');
      expect(screen.queryByTestId('timeline-inflight')).toBeNull();
      expect(within(group).getByRole('button', { name: 'Hide events' })).toBeTruthy();
      expect(await within(group).findByText('detail of rec2')).toBeTruthy();
      expect(vi.mocked(getUsageRecord)).toHaveBeenCalledWith('rec2');
    } finally { vi.useRealTimers(); }
  });

  it('a request opened only after it finished does not open a call detail by itself', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    vi.mocked(getUsageRecord).mockClear();
    renderPage();
    await userEvent.click(within((await screen.findAllByTestId('timeline-group'))[0]!).getByRole('button', { name: 'Show events' }));
    expect(screen.queryByText(/detail of/)).toBeNull();
    expect(vi.mocked(getUsageRecord)).not.toHaveBeenCalled();
  });

  it('live: the same in-progress card moves through routing, attempt, first token (ROUT-846)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let push: () => void = () => {};
      vi.mocked(streamTraces).mockImplementation(async (_q, onEvent) => { push = () => onEvent({} as never); return () => {}; });
      vi.mocked(getTimeline).mockResolvedValue({ ...makeData([]), inFlight: [pending({ stage: 'router:intake', attempts: 0 })] } as never);
      renderPage({ live: true });
      const card = await screen.findByTestId('timeline-inflight');
      const seen = [within(card).getByTestId('inflight-stage').textContent];
      for (const step of [{ stage: 'model:request', attempts: 1 }, { stage: 'content:received', attempts: 1 }]) {
        vi.mocked(getTimeline).mockResolvedValue({ ...makeData([]), inFlight: [pending(step)] } as never);
        push();
        await vi.advanceTimersByTimeAsync(1000);
        seen.push(within(card).getByTestId('inflight-stage').textContent);
      }
      expect(screen.getByTestId('timeline-inflight')).toBe(card);
      expect(new Set(seen).size).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it('not live: no stream is opened', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage({ live: false });
    await screen.findAllByTestId('timeline-group');
    expect(vi.mocked(streamTraces)).not.toHaveBeenCalled();
  });

  it('names the step a request is at', () => {
    const f = (stage: string) => stageOf(pending({ stage }) as never).key;
    expect([f('router:intake'), f('model:request'), f('model:thinking'), f('model:error'), f('model:success'), f('x')])
      .toEqual(['routing', 'attempt', 'streaming', 'retrying', 'completing', 'working']);
  });
});
