import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterDashboardTab } from './RouterDashboardTab';

const mockCan = vi.hoisted(() => vi.fn((_p: string) => true));
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: mockCan }) }));

vi.mock('../../api', () => ({
  getUsage: vi.fn(),
  getConnectionsQuota: vi.fn().mockResolvedValue([]),
}));

// ponytail: mock DateRangePicker as a plain controlled input
vi.mock('../../components/DateRangePicker', () => ({
  DateRangePicker: ({ value, onChange }: {
    value: { from: string; to: string; label: string };
    onChange: (v: { from: string; to: string; label: string }) => void;
  }) => (
    <input
      data-testid="date-range-picker"
      value={value.label}
      onChange={e => onChange({ from: '2024-01-01', to: '2024-01-31', label: e.target.value })}
    />
  ),
  PRESETS: [{ label: 'All time', range: () => ({ from: '', to: '', label: 'All time' }) }],
  RECENT_PRESETS: [
    { label: 'Last 1h', range: () => ({ from: '2024-06-01T09:00:00Z', to: '2024-06-01T10:00:00Z', label: 'Last 1h' }) },
  ],
  parseStoredRange: (v: string) => JSON.parse(v),
}));

import { getUsage, getConnectionsQuota } from '../../api';
const mockGetUsage = vi.mocked(getUsage as (...a: unknown[]) => Promise<unknown>);

function makeStats(overrides: Record<string, unknown> = {}) {
  return {
    summary: {
      totalCost: 0.003,
      totalCalls: 10,
      successCalls: 9,
      errorCalls: 1,
      blockedCalls: 0,
      completionCalls: 8,
      completionCost: 0.0028,
      routingCalls: 2,
      routingCost: 0.0002,
      latencyMedianMs: 780,
      latencyP95Ms: 2450,
      ttftMedianMs: 210,
      ttftP95Ms: 900,
      ttftSamples: 8,
    },
    byModel: {
      cheap: { calls: 8, inputTokens: 800, outputTokens: 400, cachedInputTokens: 0, cost: 0.002, errors: 0, success: 8, avgLatencyMs: 700, p95LatencyMs: 900 },
      expensive: { calls: 2, inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, cost: 0.001, errors: 1, success: 1, avgLatencyMs: 1200, p95LatencyMs: 2450 },
    },
    timeline: [],
    records: [],
    pagination: { page: 1, pageSize: 1, totalRecords: 10, totalPages: 10 },
    savings: {
      comparedCalls: 9,
      comparedCost: 0.003,
      comparedLatencyMs: 9000,
      comparedInputTokens: 1000,
      comparedOutputTokens: 500,
      cache: { inputTokens: 400, cost: 0.0009 },
      baselines: [
        { modelId: 'cheap', cost: 0.003, costDelta: 0, costDeltaPercent: 0, latencyMs: 8000, latencyDeltaMs: -1000, latencySamples: 8 },
        { modelId: 'expensive', cost: 0.03, costDelta: 0.027, costDeltaPercent: 90, latencySamples: 0 },
      ],
      optimizers: [],
    },
    // The cacheQuota block of the same request (ROUT-1259): no quota model, a hit rate of 50%.
    cacheQuota: {
      total: {
        hitRate: 0.5, callsWithoutCacheData: 0, requests: 10, requestsWithoutTrace: 0, cacheWriteTokensPerMessage: null,
        tasks: 3, callsWithoutTask: 0, modelSwitchesPerTask: 0, routingCallsPerRequest: 0.2, routingCallsWithoutTrace: 0,
        quotaCalls: 0, quotaTokens: null, quotaTokensLastHour: null, quotaTokensPeakHour: null, quotaShare: null,
        unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0,
      },
      byRouter: {},
      byModel: {},
    },
    ...overrides,
  };
}

const baseRouter = { id: 'proj-1', name: 'Test', models: [] as unknown[] };
function renderTab(router: Record<string, unknown> = baseRouter) {
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter: vi.fn() }} />;
  }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/dashboard']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
          <Route path="dashboard" element={<RouterDashboardTab />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

describe('RouterDashboardTab — unknown cost (RLY-776)', () => {
  it('the cost card and a model row say how many calls their amount leaves out', async () => {
    const base = makeStats();
    mockGetUsage.mockResolvedValue(makeStats({
      summary: { ...base.summary, unknownCostCalls: 2 },
      byModel: { ...base.byModel, cheap: { ...base.byModel.cheap, unknownCostCalls: 1 } },
    }));
    renderTab();
    await waitFor(() => expect(screen.queryByText(/\(\+2 n\/a\)/)).not.toBeNull());
    expect(screen.queryByText(/\(\+1 n\/a\)/)).not.toBeNull();
  });
});

describe('RouterDashboardTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockGetUsage.mockResolvedValue(makeStats());
  });

  it('asks the service for the savings block, scoped to the router', async () => {
    renderTab();
    await waitFor(() => expect(mockGetUsage).toHaveBeenCalled());
    const args = mockGetUsage.mock.calls[0]!;
    expect(args[1]).toBe('proj-1');
    expect(args[6]).toEqual({ savings: true, cacheQuota: true });
  });

  it('shows the cache and quota section from the same request, after the token line', async () => {
    renderTab();
    expect(await screen.findByTestId('cache-quota')).toBeInTheDocument();
    expect(screen.getByText('50.0%')).toBeInTheDocument(); // hit rate of the window
  });

  it('headlines the saving against the most expensive target', async () => {
    renderTab();
    expect(await screen.findByText('$0.0270')).toBeInTheDocument();
    expect(screen.getByText(/for everything/).textContent).toContain('expensive');
  });

  it('shows latency and TTFT median with p95 alongside', async () => {
    renderTab();
    expect(await screen.findByText('780 ms')).toBeInTheDocument();
    expect(screen.getByText(/p95 2,450 ms/)).toBeInTheDocument();
    expect(screen.getByText('210 ms')).toBeInTheDocument();
    expect(screen.getByText(/p95 900 ms/)).toBeInTheDocument();
  });

  it('shows the time to the first answer token beside the first token (ROUT-1331)', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      summary: { ...makeStats().summary, answerTtftMedianMs: 640, answerTtftP95Ms: 1800, answerTtftSamples: 8 },
    }));
    renderTab();
    expect(await screen.findByText('640 ms')).toBeInTheDocument();
    expect(screen.getByText(/p95 1,800 ms/)).toBeInTheDocument();
    expect(screen.getByText('Time to first answer token')).toBeInTheDocument();
  });

  it('says so when no call carried a TTFT', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      summary: { ...makeStats().summary, ttftSamples: 0 },
    }));
    renderTab();
    // Both cards: no first token and, from a service without the figure, no first answer token.
    expect(await screen.findAllByText('not measured on these calls')).toHaveLength(2);
  });

  it('reports tokens and the prompt-cache saving', async () => {
    renderTab();
    await screen.findByText('780 ms');
    expect(screen.getByText('1,000')).toBeInTheDocument(); // input tokens
    expect(screen.getByText('500')).toBeInTheDocument();   // output tokens
    expect(screen.getByText(/400/)).toBeInTheDocument();   // cached tokens
    expect(screen.getByText(/\$0\.0009 saved/)).toBeInTheDocument();
  });

  it('renders unpriced (null) costs as a dash instead of crashing', async () => {
    const base = makeStats();
    vi.mocked(getUsage).mockResolvedValue({
      ...base,
      savings: { ...base.savings, cache: { inputTokens: 400, cost: null } },
    } as never);
    renderTab();
    expect(await screen.findByText(/400 input tokens from cache, — saved/)).toBeInTheDocument();
  });

  it('lists one counterfactual row per target, priced and never timed', async () => {
    renderTab();
    await screen.findByText('780 ms');
    expect(screen.getByText('$0.0300')).toBeInTheDocument();
    // The time counterfactual was an estimate nobody could check: it is gone.
    expect(screen.queryByText('Time saved')).toBeNull();
    expect(screen.queryByText('no sample')).toBeNull();
  });

  it('shows the routing distribution per model', async () => {
    renderTab();
    await screen.findByText('780 ms');
    expect(screen.getByText('80.0%')).toBeInTheDocument();
    expect(screen.getByText('20.0%')).toBeInTheDocument();
  });

  it('invites the user to add targets when the router has none', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      savings: { ...makeStats().savings, baselines: [] },
    }));
    renderTab();
    expect(await screen.findByText('Add target models to this router to see the comparison.')).toBeInTheDocument();
  });

  it('shows a dash in a neutral colour, not the error colour, when there is no target to compare', async () => {
    mockGetUsage.mockResolvedValue(makeStats({ savings: { ...makeStats().savings, baselines: [] } }));
    renderTab();
    await screen.findByText('780 ms');
    const card = screen.getByText('Savings').closest('.stat-card')!;
    expect((card.querySelector('.stat-value') as HTMLElement).style.color).toBe('var(--text-muted)');
  });

  it('refetches when the period changes', async () => {
    renderTab();
    await waitFor(() => expect(mockGetUsage).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByTestId('date-range-picker'), { target: { value: 'Last 1h' } });
    await waitFor(() => expect(mockGetUsage).toHaveBeenCalledTimes(2));
    // a recent preset recomputes its window on every fetch
    expect(mockGetUsage.mock.calls[1]![2]).toBe('2024-06-01T09:00:00Z');
  });

  it('puts the sign before the dollar sign on a negative saving and pluralises errors', async () => {
    const base = makeStats();
    vi.mocked(getUsage).mockResolvedValue({
      ...base,
      summary: { ...base.summary, errorCalls: 2 },
      savings: { ...base.savings, baselines: [
        { modelId: 'cheap', cost: 0.0002, costDelta: -0.00002695, costDeltaPercent: -12.2, latencySamples: 0 },
      ] },
    } as never);
    renderTab();
    expect(await screen.findByText(/-\$0\.00002695 \(-12\.2%\)/)).toBeInTheDocument();
    expect(screen.getByText(/2 errors ·/)).toBeInTheDocument();
  });

  it('uses the singular for one error', async () => {
    renderTab();
    expect(await screen.findByText(/1 error ·/)).toBeInTheDocument();
  });

  it('surfaces a failed fetch', async () => {
    mockGetUsage.mockRejectedValue(new Error('forbidden'));
    renderTab();
    expect(await screen.findByText('forbidden')).toBeInTheDocument();
  });
});

// ── Measured optimizer savings (T63) ─────────────────────────────────────────

describe('RouterDashboardTab — what the optimizers removed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('stays hidden when no optimizer touched a call in the window', async () => {
    mockGetUsage.mockResolvedValue(makeStats());
    renderTab();
    await waitFor(() => expect(screen.getByText('Where the traffic went')).toBeInTheDocument());
    expect(screen.queryByText('What the optimizers removed')).not.toBeInTheDocument();
  });

  it('lists each optimizer with its measured tokens, cost and rollbacks', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      savings: {
        ...makeStats().savings,
        optimizers: [
          { id: 'ccr', calls: 7, tokensSaved: 4200, costSaved: 0.0126, rolledBack: 0 },
          { id: 'caveman', calls: 2, tokensSaved: 130, costSaved: 0.0004, rolledBack: 3 },
        ],
      },
    }));
    renderTab();
    await waitFor(() => expect(screen.getByText('What the optimizers removed')).toBeInTheDocument());
    expect(screen.getByText('Conversation context reduction')).toBeInTheDocument();
    expect(screen.getByText('4,200')).toBeInTheDocument();
    expect(screen.getByText('Caveman')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
  });
});

describe('RouterDashboardTab — what the compactor did', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('is hidden when the key is absent (older service) and the compactor is off', async () => {
    mockGetUsage.mockResolvedValue(makeStats());
    renderTab();
    await waitFor(() => expect(screen.getByText('Where the traffic went')).toBeInTheDocument());
    expect(screen.queryByText('What the compactor did')).toBeNull();
  });

  it('shows calls, tokens saved and summary cost', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      savings: { ...makeStats().savings, compactor: { calls: 4, tokensSaved: 12345, summaryCostUsd: 0.0021 } },
    }));
    renderTab();
    await waitFor(() => expect(screen.getByText('12,345')).toBeInTheDocument());
    expect(screen.getByText('Calls compacted')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
  });
});

describe('RouterDashboardTab — compactor cache rewrites (ROUT-1069)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('counts them next to the other compactor totals, also when they are all it did', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      savings: { ...makeStats().savings, compactor: { calls: 0, tokensSaved: 0, summaryCostUsd: 0, cacheRewrites: 37 } },
    }));
    renderTab();
    expect(await screen.findByText('Cache rewrites')).toBeInTheDocument();
    expect(screen.getByText('37')).toBeInTheDocument();
  });
});

describe('RouterDashboardTab — without report:read', () => {
  it('does not call getUsage and shows the no-permission message', async () => {
    mockCan.mockImplementation((p: string) => p !== 'report:read');
    mockGetUsage.mockClear();
    renderTab();
    await waitFor(() => expect(screen.queryByText(/permission/i)).not.toBeNull());
    expect(mockGetUsage).not.toHaveBeenCalled();
    mockCan.mockImplementation(() => true);
  });
});

// ── Empty states (ROUT-863) ──────────────────────────────────────────────────

const noCalls = (extra: Record<string, unknown> = {}) => makeStats({
  summary: { ...makeStats().summary, totalCalls: 0, successCalls: 0, errorCalls: 0 }, byModel: {}, ...extra,
});
const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');

describe('RouterDashboardTab — router never used', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); mockCan.mockImplementation(() => true); mockGetUsage.mockResolvedValue(noCalls()); });

  it('explains what the page shows and sends to Routing when the router has no models', async () => {
    renderTab();
    expect(await screen.findByText('This router has not received any requests yet')).toBeInTheDocument();
    expect(screen.getByText(/costs and saves/)).toBeInTheDocument();
    expect(screen.getByText(/needs models to send requests to/)).toBeInTheDocument();
    expect(href('Configure routing')).toBe('/dashboard/routers/proj-1/routing');
    // no zero cards, no tables, no period picker: nothing to look at yet
    expect(document.querySelector('.stat-card')).toBeNull();
    expect(document.querySelector('table')).toBeNull();
    expect(screen.queryByTestId('date-range-picker')).toBeNull();
  });

  it('an orchestrator without candidates goes to the Orchestrator tab', async () => {
    renderTab({ id: 'proj-1', name: 'Test', kind: 'orchestrator', models: [], candidates: [] });
    await screen.findByText('This router has not received any requests yet');
    expect(href('Configure the orchestrator')).toBe('/dashboard/routers/proj-1/orchestrator');
  });

  it('a passthrough without models still needs routing; without a token it needs a token', async () => {
    renderTab({ id: 'proj-1', name: 'Test', kind: 'passthrough', models: [] });
    await screen.findByText('This router has not received any requests yet');
    expect(href('Configure routing')).toBe('/dashboard/routers/proj-1/routing');
  });

  it('asks for a token when the targets are there but the router has none', async () => {
    renderTab({ id: 'proj-1', name: 'Test', models: [{ modelId: 'm' }], tokens: [] });
    expect(await screen.findByText(/create a token that clients use/)).toBeInTheDocument();
    expect(href('Create a token')).toBe('/dashboard/routers/proj-1/token');
  });

  it('a ready router offers the Connect tab, not a Playground shortcut', async () => {
    renderTab({ id: 'proj-1', name: 'Test', models: [{ modelId: 'm' }], tokens: [{ id: 't' }] });
    await screen.findByText('This router has not received any requests yet');
    expect(screen.queryByText('Send a test request')).toBeNull();
    expect(href('Connect a client')).toBe('/dashboard/routers/proj-1/connect');
  });

  it('does not report unknown tokens as missing', async () => {
    renderTab({ id: 'proj-1', name: 'Test', models: [{ modelId: 'm' }] });
    await screen.findByText('This router has not received any requests yet');
    expect(screen.queryByRole('link', { name: 'Create a token' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Connect a client' })).toBeInTheDocument();
  });

  it('offers no button for a step the user cannot do, and says so', async () => {
    mockCan.mockImplementation((p: string) => p !== 'router:write' && p !== 'token:write');
    renderTab();
    await screen.findByText('This router has not received any requests yet');
    expect(screen.queryByRole('link', { name: 'Configure routing' })).toBeNull();
    expect(screen.getByText(/do not have the permission for this step/)).toBeInTheDocument();
  });

  it('on "all time" there is no second read', async () => {
    renderTab();
    await screen.findByText('This router has not received any requests yet');
    expect(mockGetUsage).toHaveBeenCalledTimes(1);
  });

  it('does not ask for a token on a passthrough with only the pass-through entry (RLY-634)', async () => {
    renderTab({ id: 'proj-1', name: 'Test', kind: 'passthrough', models: [{ modelId: '__passthrough__' }], tokens: [] });
    await screen.findByText('This router has not received any requests yet');
    expect(screen.queryByRole('link', { name: 'Create a token' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Connect a client' })).toBeInTheDocument();
  });

  it('a role that cannot read the tokens is not told that one is missing (RLY-634)', async () => {
    mockCan.mockImplementation((p: string) => p === 'router:read' || p === 'report:read');
    renderTab({ id: 'proj-1', name: 'Test', models: [{ modelId: 'm' }], tokens: [] });
    await screen.findByText('This router has not received any requests yet');
    expect(screen.queryByText(/create a token/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Connect a client' })).toBeInTheDocument();
  });

  it('on a never used passthrough the step speaks alone: no notice (RLY-634)', async () => {
    renderTab({ id: 'proj-1', name: 'Test', kind: 'passthrough', models: [{ modelId: '__passthrough__' }, { modelId: 'm' }], tokens: [] });
    await screen.findByText(/create a token that clients use/);
    expect(screen.queryByTestId('token-notice')).toBeNull();
  });
});

describe('RouterDashboardTab — passthrough without a token of its own (RLY-634)', () => {
  const real = { id: 'proj-1', name: 'Test', kind: 'passthrough', models: [{ modelId: '__passthrough__' }, { modelId: 'm' }], tokens: [] as unknown[] };
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); mockCan.mockImplementation(() => true); mockGetUsage.mockResolvedValue(makeStats()); });

  it('says so on a router with traffic, with the link to create one', async () => {
    renderTab(real);
    expect(await screen.findByTestId('token-notice')).toHaveTextContent('This router has no token of its own: to call it directly on /v1, create one.');
    expect(href('Create a token')).toBe('/dashboard/routers/proj-1/token');
  });

  it('says so also without report:read', async () => {
    mockCan.mockImplementation((p: string) => p !== 'report:read');
    renderTab(real);
    expect(await screen.findByTestId('token-notice')).toBeInTheDocument();
  });

  it('has no link for a reader who cannot create tokens', async () => {
    mockCan.mockImplementation((p: string) => p !== 'token:write' && p !== 'router:write');
    renderTab(real);
    expect(await screen.findByTestId('token-notice')).toHaveTextContent('do not have the permission');
    expect(screen.queryByRole('link', { name: 'Create a token' })).toBeNull();
  });

  it.each([
    ['only the pass-through entry', { ...real, models: [{ modelId: '__passthrough__' }] }],
    ['a token', { ...real, tokens: [{ id: 't' }] }],
    ['tokens not sent', { ...real, tokens: undefined }],
    ['another kind', { ...real, kind: 'router' }],
  ])('says nothing with %s', async (_label, router) => {
    renderTab(router);
    await screen.findByTestId('cache-quota');
    expect(screen.queryByTestId('token-notice')).toBeNull();
  });

  it('says nothing to a role that cannot read the tokens', async () => {
    mockCan.mockImplementation((p: string) => p === 'router:read' || p === 'report:read');
    renderTab(real);
    await screen.findByTestId('cache-quota');
    expect(screen.queryByTestId('token-notice')).toBeNull();
  });
});

describe('RouterDashboardTab — empty period', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); mockCan.mockImplementation(() => true); });
  // Start on a period with data (the picker is hidden on a router that never had any), then move to an empty one.
  const goEmpty = async (history: (...a: unknown[]) => Promise<unknown>) => {
    mockGetUsage.mockResolvedValue(makeStats());
    renderTab();
    await screen.findByText('780 ms');
    mockGetUsage.mockImplementation(history);
    fireEvent.change(screen.getByTestId('date-range-picker'), { target: { value: 'Last 7 days' } });
  };

  it('with history: names the last request date and offers all time and Usage', async () => {
    await goEmpty((...a) => Promise.resolve(a[0] === 'all'
      ? makeStats({ records: [{ timestamp: '2026-03-14T10:00:00Z' }] }) : noCalls()));
    expect(await screen.findByText('No requests in this period')).toBeInTheDocument();
    expect(screen.getByText(/the latest on .*2026/)).toBeInTheDocument();
    expect(href('Open usage')).toBe('/dashboard/usage');
    const allCall = mockGetUsage.mock.calls.find(c => c[0] === 'all')!;
    expect(allCall.slice(1, 6)).toEqual(['proj-1', undefined, undefined, 1, 1]);
    mockGetUsage.mockResolvedValue(makeStats());
    fireEvent.click(screen.getByRole('button', { name: 'Show all time' }));
    expect(await screen.findByText('780 ms')).toBeInTheDocument();
  });

  it('without any history the router counts as never used', async () => {
    await goEmpty((...a) => Promise.resolve(a[0] === 'all' ? noCalls() : noCalls()));
    expect(await screen.findByText('This router has not received any requests yet')).toBeInTheDocument();
  });

  it('a failed history read still offers all time, without a date or a claim about history', async () => {
    await goEmpty((...a) => a[0] === 'all' ? Promise.reject(new Error('boom')) : Promise.resolve(noCalls()));
    expect(await screen.findByText('Try a wider period to see earlier requests.', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all time' })).toBeInTheDocument();
  });
});

describe('RouterDashboardTab — partial and passthrough data', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); mockCan.mockImplementation(() => true); mockGetUsage.mockResolvedValue(makeStats()); });

  it('hides the compactor when it is off and has no data; shows a short line when on but idle', async () => {
    renderTab();
    await screen.findByText('780 ms');
    expect(screen.queryByText('What the compactor did')).toBeNull();
  });

  it('compactor on and idle: one compact line, no table', async () => {
    renderTab({ ...baseRouter, compactor: { enabled: true, mode: 'if-needed', policies: [] } });
    expect(await screen.findByText('The compactor has not shrunk any request in this period.')).toBeInTheDocument();
    expect(document.querySelector('.empty-state')).toBeNull();
  });

  it('never shows the compactor on an orchestrator', async () => {
    mockGetUsage.mockResolvedValue(makeStats({ savings: { ...makeStats().savings, compactor: { calls: 3, tokensSaved: 5, summaryCostUsd: 0 } } }));
    renderTab({ ...baseRouter, kind: 'orchestrator' });
    await screen.findByText('780 ms');
    expect(screen.queryByText('What the compactor did')).toBeNull();
  });

  it('no targets with data: compact line with a link to Routing, only with router:write', async () => {
    mockGetUsage.mockResolvedValue(makeStats({ savings: { ...makeStats().savings, baselines: [] } }));
    renderTab();
    await screen.findByText('780 ms');
    expect(href('Configure routing')).toBe('/dashboard/routers/proj-1/routing');
  });

  it('no call reached a model: a sentence instead of an empty table', async () => {
    mockGetUsage.mockResolvedValue(makeStats({ byModel: {} }));
    renderTab();
    expect(await screen.findByText(/No call reached a model/)).toBeInTheDocument();
  });

  it('passthrough with data: cost is "not measured", no savings, one-model or compactor, cost column dashes', async () => {
    renderTab({ ...baseRouter, kind: 'passthrough' });
    await screen.findByText('780 ms');
    expect(screen.getByText('Not measured')).toBeInTheDocument();
    expect(screen.getByText(/forwards the response without reading its tokens/)).toBeInTheDocument();
    expect(screen.queryByText('Savings')).toBeNull();
    expect(screen.queryByText('If everything had gone to one model')).toBeNull();
    expect(screen.queryByText('What the compactor did')).toBeNull();
    expect(screen.queryByText('Input')).toBeNull();
    expect(screen.queryByText('$0.0020')).toBeNull();
    expect(screen.getByText('Reliability')).toBeInTheDocument();
  });
});

describe('RouterDashboardTab — quota (ROUT-1398)', () => {
  const QUOTA = [{ id: 'c1', label: 'Claude Max', enabled: true, windows: [{ window: 'unified-7d', kind: 'weekly', unit: 'percent', limit: 100, used: 5, remaining: 95, origin: 'header', stale: false, throttle: { cap: 80, grant: 0.5 } }] }];
  const warning = { code: 'quota_throttle_no_effect', providerId: 'anthropic', connectionId: 'c1', targetModelIds: ['m1'], suggestedModelIds: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockCan.mockImplementation(() => true);
    mockGetUsage.mockResolvedValue(makeStats());
    vi.mocked(getConnectionsQuota).mockResolvedValue(QUOTA as never);
  });

  it('shows the quota of the router above the period, which does not govern it', async () => {
    renderTab();
    const link = await screen.findByRole('link', { name: 'Claude Max' });
    const picker = await screen.findByTestId('date-range-picker');
    expect(link.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getConnectionsQuota).toHaveBeenCalledWith('proj-1');
    fireEvent.change(picker, { target: { value: 'Last 1h' } });
    await waitFor(() => expect(mockGetUsage).toHaveBeenCalledTimes(2));
    expect(getConnectionsQuota).toHaveBeenCalledTimes(1);
  });

  it('is there without report:read', async () => {
    mockCan.mockImplementation(p => p !== 'report:read');
    renderTab();
    expect(await screen.findByRole('link', { name: 'Claude Max' })).toBeInTheDocument();
  });

  it('warns beside the block only when the throttle has no effect', async () => {
    renderTab({ ...baseRouter, routingWarnings: [warning, { code: 'targets_single_subscription', providerId: 'anthropic', targetModelIds: ['m1'] }] });
    await screen.findByRole('link', { name: 'Claude Max' });
    expect(screen.getAllByTestId('routing-warning')).toHaveLength(1);
  });
});
