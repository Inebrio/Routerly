import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterDashboardTab } from './RouterDashboardTab';

const mockCan = vi.hoisted(() => vi.fn((_p: string) => true));
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: mockCan }) }));

vi.mock('../../api', () => ({
  getUsage: vi.fn(),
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
  RECENT_PRESETS: [
    { label: 'Last 1h', range: () => ({ from: '2024-06-01T09:00:00Z', to: '2024-06-01T10:00:00Z', label: 'Last 1h' }) },
  ],
  parseStoredRange: (v: string) => JSON.parse(v),
}));

import { getUsage } from '../../api';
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
    ...overrides,
  };
}

function renderTab() {
  function LayoutWrapper() {
    return <Outlet context={{ router: { id: 'proj-1', name: 'Test', models: [] }, setRouter: vi.fn() }} />;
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
    expect(args[6]).toEqual({ savings: true });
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

  it('says so when no call carried a TTFT', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      summary: { ...makeStats().summary, ttftSamples: 0 },
    }));
    renderTab();
    expect(await screen.findByText('not measured on these calls')).toBeInTheDocument();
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
    expect(await screen.findByText(/\(— saved\)/)).toBeInTheDocument();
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

  it('renders an empty state when the router saw no traffic', async () => {
    mockGetUsage.mockResolvedValue(makeStats({
      summary: { ...makeStats().summary, totalCalls: 0 },
    }));
    renderTab();
    expect(await screen.findByText('No traffic for this router in the selected period.')).toBeInTheDocument();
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
    expect(screen.getByText('Conversation Context Reduction')).toBeInTheDocument();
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

  it('shows the empty state when the key is absent (older service) or zero', async () => {
    mockGetUsage.mockResolvedValue(makeStats());
    renderTab();
    await waitFor(() => expect(screen.getByText('What the compactor did')).toBeInTheDocument());
    expect(screen.getByText('The compactor has not shrunk any request in this period.')).toBeInTheDocument();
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
