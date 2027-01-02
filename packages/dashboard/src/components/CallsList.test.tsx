import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { CallsList, stageOf, type CallsListProps } from './CallsList';

vi.mock('../api', () => ({ getTimeline: vi.fn(), streamTraces: vi.fn() }));
vi.mock('./DateRangePicker', () => ({ RECENT_PRESETS: [] }));
import { getTimeline, streamTraces } from '../api';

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
        ev({ id: 'e2', attempt: 2, final: true, modelId: 'anthropic/claude', ttftMs: 80, answerTtftMs: 950, recordId: 'rec2' }),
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
  modelIds: [], requestType: 'all', tag: '', kind: 'all', outcome: 'all', routerNames: { r1: 'Main router' }, live: false, refreshKey: 0,
};
const renderPage = (o: Partial<CallsListProps> = {}) => render(<MemoryRouter><CallsList {...baseProps} {...o} /></MemoryRouter>);

beforeEach(() => {
  vi.mocked(getTimeline).mockReset();
  vi.mocked(streamTraces).mockReset();
  vi.mocked(streamTraces).mockResolvedValue(() => {});
});

describe('CallsList', () => {
  it('marks an accessory request, finished or in progress, and asks the service for the filter (ROUT-1110)', async () => {
    const data = makeData();
    (data.groups[0] as Record<string, unknown>).auxiliary = 'classifier';
    data.inFlight = [{ traceId: 'live', timestamp: '2024-06-02T10:00:00Z', elapsedMs: 1, attempts: 0, stage: 'router:intake', auxiliary: 'title' }];
    vi.mocked(getTimeline).mockResolvedValue(data as never);
    renderPage({ auxiliary: 'only' });
    await waitFor(() => expect(screen.getAllByTestId('auxiliary-badge').map(b => b.textContent)).toEqual(['Accessory: Title', 'Accessory: Classifier']));
    expect(vi.mocked(getTimeline).mock.calls[0]![0]).toMatchObject({ auxiliary: 'only' });
  });

  it('labels a routing call made by a reserve model with its number (ROUT-1120)', async () => {
    const groups = [{
      id: 'tr8', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:01Z', durationMs: 900, routerId: 'r1',
      outcome: 'success', attempts: 0, fallback: false, correlated: true, cost: 0.001,
      events: [ev({ id: 'rt1', kind: 'routing', modelId: 'deepseek/flash', routingReserve: 2, recordId: 'rec8' }), ev({ id: 'rt0', kind: 'routing', modelId: 'anthropic/haiku', recordId: 'rec7' })],
    }];
    vi.mocked(getTimeline).mockResolvedValue(makeData(groups) as never);
    renderPage();
    const badges = await screen.findAllByTestId('event-routing-reserve');
    expect(badges.map(b => b.textContent)).toEqual(['reserve 2']);
  });

  it('tells apart two routing calls to the same model by what each decided for (ROUT-1000)', async () => {
    const groups = [{
      id: 'tr9', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:01Z', durationMs: 900, routerId: 'r1',
      outcome: 'success', attempts: 0, fallback: false, correlated: true, cost: 0.001,
      events: [ev({ id: 'p1', kind: 'routing', modelId: 'deepseek/flash', purpose: 'llm', recordId: 'rec9' }), ev({ id: 'p2', kind: 'routing', modelId: 'deepseek/flash', purpose: 'call-config', recordId: 'rec10' }), ev({ id: 'p3', kind: 'routing', modelId: 'deepseek/flash', recordId: 'rec11' })],
    }];
    vi.mocked(getTimeline).mockResolvedValue(makeData(groups) as never);
    renderPage();
    const badges = await screen.findAllByTestId('event-routing-purpose');
    expect(badges.map(b => b.textContent)).toEqual(['AI routing policy', 'Call configuration']);
  });

  it('marks a call that moved its conversation to another model and asks the list for those only (ROUT-1108)', async () => {
    const groups = [{
      id: 'tr9', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:01Z', durationMs: 900, routerId: 'r1',
      outcome: 'success', attempts: 1, fallback: false, correlated: true, cost: 0.01,
      events: [ev({ id: 'c1', final: true, modelId: 'anthropic/claude', recordId: 'rec9', cacheSwitch: { fromModel: 'openai/gpt-4o', contextTokens: 4000, rewrittenTokens: 4000, cost: 0.01, reason: 'model_change' } })],
    }];
    vi.mocked(getTimeline).mockResolvedValue(makeData(groups) as never);
    renderPage({ cacheSwitch: true });
    const badge = await screen.findByTestId('event-cache-switch');
    expect(badge.textContent).toBe('Model change');
    expect(badge.getAttribute('title')).toContain('openai/gpt-4o');
    expect(vi.mocked(getTimeline).mock.calls[vi.mocked(getTimeline).mock.calls.length - 1]![0]).toMatchObject({ cacheSwitch: 'true' });
  });

  it('does not add the cache switch filter unless asked', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('timeline-group')).toHaveLength(2));
    expect(vi.mocked(getTimeline).mock.calls[vi.mocked(getTimeline).mock.calls.length - 1]![0]).not.toHaveProperty('cacheSwitch');
  });

  it('renders groups with router name, fallback and not-correlated markers, null cost as an em dash', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('timeline-group')).toHaveLength(2));
    expect(screen.getByText('Main router')).toBeTruthy();
    expect(screen.getByText('2 attempts')).toBeTruthy();
    expect(screen.getByText('Fallback')).toBeTruthy();
    expect(screen.getByText('Not correlated')).toBeTruthy();
    // A group of model calls with no known cost reads n/a; a group of MCP activity alone has no cost to know: a dash.
    const [modelGroup, activityGroup] = screen.getAllByTestId('group-cost');
    expect(modelGroup!.textContent).toBe('n/a');
    expect(activityGroup!.textContent).toBe('—');
    expect(activityGroup!.querySelector('.text-muted')).not.toBeNull();
  });

  it('a group with a known and an unknown cost shows the amount and how many calls are left out (RLY-776)', async () => {
    const groups = defaultGroups();
    vi.mocked(getTimeline).mockResolvedValue(makeData([{ ...groups[0], cost: 0.002, unknownCostCalls: 1 }]) as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    expect(screen.getByTestId('group-cost').textContent).toBe('$0.002 (+1 n/a)');
  });

  it('a fallback answered by a quota model says so in the badge, one badge only (ROUT-1066)', async () => {
    const [first] = defaultGroups();
    vi.mocked(getTimeline).mockResolvedValue(makeData([
      { ...first, id: 'quota', quotaFallback: true },
      // The primary was passed over without a record of its own: the badge still shows.
      { ...first, id: 'single', attempts: 1, fallback: false, quotaFallback: true },
      { ...first, id: 'plain' },
    ]) as never);
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('timeline-group')).toHaveLength(3));
    const [quota, single, plain] = screen.getAllByTestId('timeline-group');
    expect(within(quota!).getByText('Quota fallback')).toBeTruthy();
    expect(within(quota!).queryByText('Fallback')).toBeNull();
    expect(within(single!).getByText('Quota fallback')).toBeTruthy();
    expect(within(plain!).getByText('Fallback')).toBeTruthy();
    expect(within(plain!).queryByText('Quota fallback')).toBeNull();
  });

  it('an attempt whose provider reported no tokens reads n/a, not 0 in / 0 out (ROUT-663)', async () => {
    const groups = defaultGroups();
    groups[0]!.events = [ev({ id: 'w1', attempt: 1, final: true, modelId: 'web/claude', recordId: 'rw', inputTokens: 0, outputTokens: 0, tokensUnknown: true })];
    vi.mocked(getTimeline).mockResolvedValue(makeData(groups) as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const row = screen.getAllByTestId('timeline-event')[0]!;
    expect(within(row).getByText(/n\/a/)).toBeTruthy();
    expect(row.textContent).not.toMatch(/0 in/);
  });

  it('names an MCP call by its own event: kind and tool name, once (ROUT-588, ROUT-855)', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const [modelRow, mcpRow] = screen.getAllByTestId('timeline-group');
    expect(within(modelRow!).queryByText('MCP')).toBeNull();
    expect(within(mcpRow!).getByText('MCP')).toBeTruthy();
    expect(within(mcpRow!).getAllByText('list_models')).toHaveLength(1);
  });

  it('separates the reason of a block from its HTTP status, and names the budget in words (RLY-739)', async () => {
    const group = { ...defaultGroups()[1], id: 'g', events: [ev({ id: 'b', outcome: 'blocked', blockedBy: 'budget', errorStatus: 429, cost: null })] };
    vi.mocked(getTimeline).mockResolvedValue(makeData([group]) as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    expect(screen.getByTestId('timeline-event').textContent).toContain('Blocked by Budget exceeded · HTTP 429');
  });

  it('says in words why Routerly refused a forwarded request, and keeps a rule name as it is (RLY-636)', async () => {
    const groups = defaultGroups();
    const blocked = (id: string, blockedBy: string) => ({ ...groups[1], id, events: [ev({ id, outcome: 'blocked', blockedBy, errorMessage: blockedBy, cost: null })] });
    vi.mocked(getTimeline).mockResolvedValue(makeData([blocked('b1', 'security_unreadable_format'), blocked('b2', 'pii_reversible_unsupported'), blocked('b3', 'my-rule')]) as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    const text = screen.getAllByTestId('timeline-event').map((e) => e.textContent).join('|');
    expect(text).toContain('Security checks: unreadable format');
    expect(text).toContain('Security checks: reversible PII redaction not available');
    expect(text).toContain('my-rule');
    // A message that repeats the reason is not written twice.
    expect(screen.getAllByTestId('timeline-event')[2]!.textContent!.split('my-rule')).toHaveLength(2);
    expect(text).not.toContain('security_unreadable_format');
  });

  it('flags a request whose client dropped the stream (ROUT-563)', async () => {
    const groups = defaultGroups();
    vi.mocked(getTimeline).mockResolvedValue(makeData([{ ...groups[0], clientAborted: true }]) as never);
    renderPage();
    await waitFor(() => expect(screen.getByTestId('group-aborted')).toBeTruthy());
    expect(screen.getByTestId('group-aborted').textContent).toBe('Client disconnected');
  });

  it('shows every request with its events and a Details link that opens the call in the side panel, nothing to open in the row (ROUT-855, ROUT-991)', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    renderPage();
    await waitFor(() => screen.getAllByTestId('timeline-group'));
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    expect(document.querySelector('details, [data-testid="record-detail"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show events' })).toBeNull();
    const groups = screen.getAllByTestId('timeline-group');
    const events = screen.getAllByTestId('timeline-event');
    expect(events).toHaveLength(3);
    expect(within(events[0]!).getByText('upstream 500')).toBeTruthy();
    expect(within(events[0]!).getByTestId('event-cost').textContent).toBe('n/a');
    expect(within(events[1]!).getByTestId('event-cost').textContent).toBe('$0.002');
    expect(within(events[1]!).getByText(/TTFT 80 ms · answer 950 ms/)).toBeTruthy();
    expect(events[0]!.textContent).not.toContain('answer');
    expect(within(events[0]!).getByRole('link', { name: 'Details' }).getAttribute('href')).toBe('/?call=rec1');
    expect(within(events[1]!).getByRole('link', { name: 'Details' }).getAttribute('href')).toBe('/?call=rec2');
    expect(within(events[2]!).queryByRole('link', { name: 'Details' })).toBeNull();
    expect(screen.queryByText('Open usage record')).toBeNull();
    expect(screen.getByText(/Blocked by perm/)).toBeTruthy();
    expect(within(groups[1]!).getAllByTestId('timeline-event').length).toBeGreaterThan(0);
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

  it('a request in progress opens in the side panel by trace id, without reading the trace here', async () => {
    vi.mocked(getTimeline).mockResolvedValue({ ...makeData(), inFlight: [pending()] } as never);
    renderPage();
    const card = await screen.findByTestId('timeline-inflight');
    expect(within(card).getByRole('link', { name: 'Details' }).getAttribute('href')).toBe('/?call=live1');
    expect(document.querySelector('[aria-expanded]')).toBeNull();
  });

  it('the list page is in the URL, and a filter change returns to page 1', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData() as never);
    const r = render(<MemoryRouter initialEntries={['/dashboard/usage?page=3']}><CallsList {...baseProps} /></MemoryRouter>);
    await screen.findAllByTestId('timeline-group');
    expect(vi.mocked(getTimeline).mock.calls[0]![0]).toMatchObject({ page: 3 });
    // Opening a call keeps the list page in the address (ROUT-991).
    expect(screen.getAllByRole('link', { name: 'Details' })[0]!.getAttribute('href')).toBe('/dashboard/usage?page=3&call=rec1');
    r.rerender(<MemoryRouter initialEntries={['/dashboard/usage?page=3']}><CallsList {...baseProps} outcome="error" /></MemoryRouter>);
    await waitFor(() => expect(vi.mocked(getTimeline).mock.calls[vi.mocked(getTimeline).mock.calls.length - 1]![0]).toMatchObject({ page: 1, outcome: 'error' }));
  });

  it('Next moves the list to page 2 and it stays there, with a real router (ROUT-855 return 2)', async () => {
    vi.mocked(getTimeline).mockImplementation(async (q) => ({
      ...makeData(), pagination: { page: q?.page ?? 1, pageSize: 25, totalRecords: 58, totalPages: 3 },
    }) as never);
    let search = '';
    function Probe() { search = useLocation().search; return null; }
    render(<MemoryRouter initialEntries={['/dashboard/usage']}><CallsList {...baseProps} /><Probe /></MemoryRouter>);
    await screen.findByText('Page 1 of 3');
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2 of 3');
    await new Promise(r => setTimeout(r, 50));
    expect(screen.getByText('Page 2 of 3')).toBeTruthy();
    expect(search).toBe('?page=2');
    expect(vi.mocked(getTimeline).mock.calls[vi.mocked(getTimeline).mock.calls.length - 1]![0]).toMatchObject({ page: 2 });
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

  it('live: the in-progress card becomes the finished request in place', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let push: () => void = () => {};
      vi.mocked(streamTraces).mockImplementation(async (_q, onEvent) => { push = () => onEvent({} as never); return () => {}; });
      const finished = { ...defaultGroups()[0]!, id: 'live1' };
      vi.mocked(getTimeline).mockResolvedValue({ ...makeData([]), inFlight: [pending()] } as never);
      renderPage({ live: true });
      await screen.findByTestId('timeline-inflight');
      vi.mocked(getTimeline).mockResolvedValue(makeData([finished]) as never);
      push();
      await vi.advanceTimersByTimeAsync(1000);
      const group = await screen.findByTestId('timeline-group');
      expect(screen.queryByTestId('timeline-inflight')).toBeNull();
      expect(within(group).getAllByRole('link', { name: 'Details' })).toHaveLength(2);
    } finally { vi.useRealTimers(); }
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

describe('experiment badge (ROUT-1305)', () => {
  const group = (o: Record<string, unknown>) => [{
    id: 'x1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:01Z', durationMs: 10, routerId: 'r1', outcome: 'success', attempts: 1,
    fallback: false, correlated: true, cost: null, events: [ev({ id: 'x-e1', final: true, recordId: 'xr1' })], ...o,
  }];
  const names = { ex1: { name: 'Prompt test', variants: { v1: 'Cheap' } } };
  const badge = async (g: unknown[], experimentNames?: typeof names) => {
    vi.mocked(getTimeline).mockResolvedValue(makeData(g) as never);
    renderPage({ experimentNames });
    return (await screen.findByTestId('experiment-badge')).textContent;
  };
  it('names the experiment and the variant', async () => { expect(await badge(group({ experimentId: 'ex1', experimentVariantId: 'v1' }), names)).toBe('Experiment · Prompt test · Cheap'); });
  it('a variant gone reads as deleted in words, as the call detail does; its id only in the title (ROUT-1022)', async () => {
    expect(await badge(group({ experimentId: 'ex1', experimentVariantId: 'v9' }), names)).toBe('Experiment · Prompt test · variant deleted');
    expect(screen.getByTestId('experiment-badge').getAttribute('title')).toContain('v9');
  });
  it('a record with no variant shows the experiment only', async () => { expect(await badge(group({ experimentId: 'ex1' }), names)).toBe('Experiment · Prompt test'); });
  it('a deleted experiment reads as deleted in words, its ids only in the title (ROUT-1022)', async () => {
    expect(await badge(group({ experimentId: 'exX', experimentVariantId: 'v1' }), names)).toBe('Experiment deleted');
    expect(screen.getByTestId('experiment-badge').getAttribute('title')).toBe('exX · v1');
  });
  it('without experiments:read it only says Experiment', async () => { expect(await badge(group({ experimentId: 'ex1', experimentVariantId: 'v1' }))).toBe('Experiment'); });
  it('a call with no experiment has no badge', async () => {
    vi.mocked(getTimeline).mockResolvedValue(makeData(group({})) as never);
    renderPage({ experimentNames: names });
    await screen.findByTestId('timeline-group');
    expect(screen.queryByTestId('experiment-badge')).toBeNull();
  });
});
