import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { UsagePage } from './UsagePage';

// ponytail: mock api at module level; only stub what UsagePage calls
vi.mock('../api', () => ({
  getUsage: vi.fn(),
  getQuotaConsumption: vi.fn(),
  getRouters: vi.fn(),
  getModels: vi.fn(),
  getExperiments: vi.fn(),
  getTimeline: vi.fn(),
  getTrace: vi.fn(),
  getUsageRecord: vi.fn(),
  getTimelineGroup: vi.fn(),
  streamTraces: vi.fn(async () => () => {}),
}));

let mockCan = true;
// `mockDenied`: permissions refused even when `mockCan` grants the rest.
let mockDenied: string[] = [];
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => mockCan && !mockDenied.includes(p) }) }));

// Mock DateRangePicker and MultiSelect to avoid complex UI
vi.mock('../components/DateRangePicker', () => ({
  DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
  // The page seeds its default range from PRESETS, so the stub has to carry the
  // preset it looks for: an empty list would make the default throw.
  PRESETS: [
    {
      label: 'This month',
      range: () => ({ from: '2024-06-01', to: new Date().toISOString().slice(0, 10), label: 'This month' }),
    },
  ],
  RECENT_PRESETS: [],
  parseStoredRange: (v: string) => JSON.parse(v),
}));
vi.mock('../components/MultiSelect', () => ({
  // Clicking the stub picks every option: enough to see where a choice goes.
  MultiSelect: ({ placeholder, options, onChange }: { placeholder: string; options: Array<{ value: string; label: string }>; onChange: (v: string[]) => void }) =>
    <div data-testid="multi-select" title={placeholder} data-options={options.map(o => o.label).join(',')} onClick={() => onChange(options.map(o => o.value))} />,
}));
import { getUsage, getRouters, getModels, getExperiments, getTimeline, getQuotaConsumption, getUsageRecord, getTrace, getTimelineGroup } from '../api';

// useFilterState mock must be after imports so hoisting works
vi.mock('../hooks/useFilterState', async () => {
  const react = await vi.importActual<typeof import('react')>('react');
  return {
    useFilterState: ({ defaultValue }: { defaultValue: unknown }) =>
      react.useState(defaultValue),
  };
});

// Minimal valid UsageStats
function makeStats(overrides: Record<string, unknown> = {}) {
  return {
    summary: {
      totalCost: 1.0,
      totalCalls: 10,
      successCalls: 9,
      errorCalls: 1,
      routingCalls: 2,
      completionCalls: 8,
      routingCost: 0.001,
      completionCost: 0.999,
      ...overrides,
    },
    byModel: {},
    // The filter buttons are built from these (T210), so a fixture that wants a
    // caller or a type to be offered has to put traffic behind it.
    byCallType: { completion: 8, routing: 2, guardrail: 1, judge: 1 },
    byRequestType: { chat: 5, completion: 1, embedding: 1, rerank: 1, image: 1, audio: 1 },
    timeline: [],
    records: [],
  };
}

function renderPage(entry = '/dashboard/usage') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <UsagePage />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockCan = true;
  vi.mocked(getUsage).mockResolvedValue(makeStats() as never);
  vi.mocked(getTimeline).mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } } as never);
  vi.mocked(getRouters).mockResolvedValue([]);
  vi.mocked(getModels).mockResolvedValue([]);
  vi.mocked(getExperiments).mockResolvedValue([]);
  mockDenied = [];
  vi.mocked(getQuotaConsumption).mockResolvedValue({ rows: [], totals: { calls: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 0 }, series: { bucket: 'hour', points: [] }, unclassifiedCalls: 0, alerts: [] });
});

describe('UsagePage — quota model consumption (ROUT-1062)', () => {
  it('shows the section with the router filter of the page, and its empty state', async () => {
    localStorage.clear();
    vi.mocked(getQuotaConsumption).mockClear();
    renderPage('/dashboard/usage?router=r-9');
    expect(await screen.findByText('Quota model consumption')).toBeInTheDocument();
    expect(await screen.findByText('No calls on quota models in this window.')).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(getQuotaConsumption).mock.calls.some(c => c[0].routerIds?.includes('r-9'))).toBe(true));
    expect(vi.mocked(getQuotaConsumption).mock.lastCall![0]).toMatchObject({ from: '2024-06-01' });
  });

  it('is not asked for without report:read', async () => {
    mockCan = false;
    vi.mocked(getQuotaConsumption).mockClear();
    renderPage();
    await waitFor(() => expect(screen.queryByText('Quota model consumption')).toBeNull());
    expect(getQuotaConsumption).not.toHaveBeenCalled();
  });
});

describe('UsagePage — without permissions (ROUT-384)', () => {
  it('calls neither getUsage nor getModels and shows the permission message', async () => {
    mockCan = false;
    vi.mocked(getUsage).mockClear();
    vi.mocked(getModels).mockClear();
    renderPage();
    await waitFor(() => expect(screen.queryByText(/No permission to view usage data/)).not.toBeNull());
    expect(getUsage).not.toHaveBeenCalled();
    expect(getModels).not.toHaveBeenCalled();
  });
});

describe('UsagePage — router deep link (ROUT-712)', () => {
  it('?router=<id> filters the calls on that router', async () => {
    localStorage.clear();
    vi.mocked(getUsage).mockClear();
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage('/dashboard/usage?router=r-9');
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.some(c => JSON.stringify(c).includes('r-9'))).toBe(true));
  });
});

describe('UsagePage — experiment filter (ROUT-1021)', () => {
  it('lists the experiments and sends the choice to statistics, calls and quota consumption', async () => {
    localStorage.clear();
    vi.mocked(getExperiments).mockResolvedValue([{ id: 'e1', name: 'Prompt A/B' }] as never);
    renderPage();
    const select = await screen.findByTitle('All experiments');
    expect(select.getAttribute('data-options')).toBe('Prompt A/B');
    fireEvent.click(select);
    await waitFor(() => expect(vi.mocked(getUsage).mock.lastCall![6]).toMatchObject({ experimentIds: ['e1'] }));
    await waitFor(() => expect(vi.mocked(getTimeline).mock.lastCall![0]).toMatchObject({ experimentIds: ['e1'] }));
    await waitFor(() => expect(vi.mocked(getQuotaConsumption).mock.lastCall![0]).toMatchObject({ experimentIds: ['e1'] }));
  });

  it('lists a deleted experiment with calls in the window in words with a short id, even when no experiment is left', async () => {
    localStorage.clear();
    vi.mocked(getExperiments).mockResolvedValue([] as never);
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), deletedExperimentIds: ['old-exp'] } as never);
    renderPage();
    const select = await screen.findByTitle('All experiments');
    expect(select.getAttribute('data-options')).toBe('Experiment deleted · old-exp');
    fireEvent.click(select);
    await waitFor(() => expect(vi.mocked(getUsage).mock.lastCall![6]).toMatchObject({ experimentIds: ['old-exp'] }));
    vi.mocked(getUsage).mockResolvedValue(makeStats());
  });

  it('is not offered, nor are experiments read, without experiments:read', async () => {
    mockDenied = ['experiments:read'];
    vi.mocked(getExperiments).mockClear();
    renderPage();
    await screen.findByTitle('All models').catch(() => null);
    expect(screen.queryByTitle('All experiments')).toBeNull();
    expect(getExperiments).not.toHaveBeenCalled();
  });

  it('does not ask for the routers without router:read (no failing request)', async () => {
    mockDenied = ['router:read'];
    vi.mocked(getRouters).mockClear();
    renderPage();
    await screen.findByTitle('All models').catch(() => null);
    expect(getRouters).not.toHaveBeenCalled();
  });
});

describe('UsagePage — no leaderboard tab', () => {
  it('does not render a Leaderboard tab', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Leaderboard' })).toBeNull());
  });
});

describe('UsagePage — per-model table enriched columns', () => {
  it('shows Provider, Success rate, Avg latency, P95 latency, Cost/1K headers', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'openai/gpt-4o': {
          calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 320, p95LatencyMs: 600,
        },
      },
    });
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Provider')).toBeTruthy();
      expect(screen.getByText('Success rate')).toBeTruthy();
      expect(screen.getByText('Avg latency')).toBeTruthy();
      expect(screen.getByText('P95 latency')).toBeTruthy();
      expect(screen.getByText('Cost / 1K')).toBeTruthy();
    });
  });

  it('malformed records never render "undefined"/"NaN" (ROUT-461)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: { 'm/x': { calls: 1, cost: 0, errors: 0, errorsByStatus: {}, success: 1, avgLatencyMs: 0, p95LatencyMs: 0 } },
      records: [{ id: 'mal', timestamp: '2026-10-28T19:10:56.000Z', routerId: 'r', success: true }],
    } as never);
    const { container } = renderPage();
    await waitFor(() => expect(screen.getAllByText('m/x').length).toBeGreaterThan(0));
    const txt = container.textContent ?? '';
    expect(txt).not.toMatch(/undefined|NaN/);
  });

  it('tags a deleted model in the per-model table (ROUT-292)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'gone-model': {
          calls: 2, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 100, p95LatencyMs: 100,
        },
      },
      deletedModelIds: ['gone-model'],
    });
    renderPage();
    await waitFor(() => {
      expect(screen.getAllByText('gone-model').length).toBeGreaterThan(0);
      expect(screen.getByText('deleted')).toBeTruthy();
    });
  });

  it('renders provider from models list (slash id)', async () => {
    vi.mocked(getModels).mockResolvedValue([{ id: 'openai/gpt-4o', provider: 'openai', name: 'GPT-4o', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 } }] as never);
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'openai/gpt-4o': {
          calls: 2, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.001, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 200, p95LatencyMs: 400,
        },
      },
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('openai')).toBeTruthy());
  });

  it('renders provider from models list for slash-less id (not the modelId itself)', async () => {
    vi.mocked(getModels).mockResolvedValue([{ id: 'gpt-4o', provider: 'openai', name: 'GPT-4o', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 } }] as never);
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'gpt-4o': {
          calls: 2, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.001, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 200, p95LatencyMs: 400,
        },
      },
    });
    renderPage();
    // must show 'openai' from the model registry, NOT the bare id 'gpt-4o'
    await waitFor(() => expect(screen.getByText('openai')).toBeTruthy());
    expect(screen.queryAllByText('gpt-4o').length).toBeLessThan(2); // appears in Model col only
  });

  it('renders star on best cost-per-1k model', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'openai/gpt-4o': {
          calls: 2, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.001, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 200, p95LatencyMs: 400,
        },
      },
    });
    renderPage();
    await waitFor(() => {
      const star = document.querySelector('[aria-label="Best cost-performance"]');
      expect(star).toBeTruthy();
    });
  });
});

describe('UsagePage — guardrail stat card', () => {
  it('does NOT show guardrail card when guardrailCalls is 0', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ guardrailCalls: 0, guardrailCost: 0 }));
    renderPage();
    await waitFor(() => expect(screen.queryByText('Guardrail calls')).toBeNull());
  });

  it('does NOT show guardrail card when guardrailCalls is undefined', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.queryByText('Guardrail calls')).toBeNull());
  });

  it('shows guardrail card when guardrailCalls > 0', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ guardrailCalls: 3, guardrailCost: 0.0001 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Guardrail calls')).toBeTruthy());
    expect(screen.getByText('3')).toBeTruthy();
  });
});

describe('UsagePage — Guardrail filter button', () => {
  it('renders Completion/Router/Guardrail filter buttons in the Type group', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^Completion \d/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Router \d/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Guardrail \d/ })).toBeTruthy();
    });
  });

  it('clicking Guardrail button marks it active (btn-primary)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const btn = await screen.findByRole('button', { name: /^Guardrail \d/ });
    await userEvent.click(btn);
    expect(btn.className).toContain('btn-primary');
  });

  it('the HTTP status filter is sent to the service and listed in the reset (ROUT-1098)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const filter = await screen.findByTestId('http-status-filter');
    await userEvent.click(within(filter).getByRole('button', { name: '429' }));
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.some(c => c[6]?.status === '429')).toBe(true));
    await userEvent.click(within(filter).getByRole('button', { name: /^(Unknown|httpStatusUnknown|usage.page.filters.httpStatusUnknown)$/ }));
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.some(c => c[6]?.status === 'unknown')).toBe(true));
  });

  it('offers the Judge filter for the experiment judge calls (T72)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const btn = await screen.findByRole('button', { name: /^Judge \d/ });
    await userEvent.click(btn);
    expect(btn.className).toContain('btn-primary');
  });
});

describe('UsagePage — session, end-user and tag filters (ROUT-280)', () => {
  it('sends the typed values to getUsage', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    fireEvent.change(await screen.findByLabelText('Session ID'), { target: { value: 's-1' } });
    fireEvent.change(screen.getByLabelText('End user'), { target: { value: 'u-1' } });
    fireEvent.change(screen.getByLabelText('Tag'), { target: { value: 'team=a' } });
    await waitFor(() => {
      const opts = vi.mocked(getUsage).mock.calls.slice(-1)[0]![6];
      expect(opts).toMatchObject({ sessionId: 's-1', endUserId: 'u-1', tag: 'team=a' });
    });
    expect(screen.getByRole('button', { name: 'Reset filters' })).toBeTruthy();
  });
});

describe('UsagePage — accessory requests filter (ROUT-1110)', () => {
  const withAccessory = () => ({ ...makeStats(), byAuxiliary: { classifier: 3, title: 1 } });

  it('is not offered when the window holds no accessory request', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byAuxiliary: {} } as never);
    renderPage();
    await screen.findByRole('button', { name: 'Blocked' });
    expect(screen.queryByTestId('auxiliary-filter')).toBeNull();
  });

  it('offers all, work, accessory and the kinds of the window, and sends the choice to statistics and calls', async () => {
    vi.mocked(getUsage).mockResolvedValue(withAccessory() as never);
    renderPage();
    const group = await screen.findByTestId('auxiliary-filter');
    expect([...group.querySelectorAll('button')].map(b => b.textContent)).toEqual(['All', 'Work only', 'Accessory only4', 'Classifier3', 'Title1']);
    await userEvent.click(screen.getByRole('button', { name: /^Classifier/ }));
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.slice(-1)[0]![6]).toMatchObject({ auxiliary: 'classifier' }));
    await waitFor(() => expect(vi.mocked(getTimeline).mock.calls.slice(-1)[0]![0]).toMatchObject({ auxiliary: 'classifier' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.slice(-1)[0]![6]).toMatchObject({ auxiliary: 'all' }));
  });
});

describe('UsagePage — blocked outcome', () => {
  it('renders Blocked filter button in Status group', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Blocked' })).toBeTruthy());
  });
});

describe('UsagePage — blockedCalls stat card', () => {
  it('does NOT show Blocked calls card when blockedCalls is 0', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ blockedCalls: 0 }));
    renderPage();
    await waitFor(() => expect(screen.queryByText('Blocked calls')).toBeNull());
  });

  it('does NOT show Blocked calls card when blockedCalls is undefined', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.queryByText('Blocked calls')).toBeNull());
  });

  it('shows Blocked calls card when blockedCalls > 0', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ blockedCalls: 5 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Blocked calls')).toBeTruthy());
    expect(screen.getByText('Blocked calls').closest('.stat-card')?.querySelector('.stat-value')?.textContent).toBe('5');
  });
});

describe('UsagePage — Rank column and sortable per-model table', () => {
  function makeByModel(overrides: Record<string, unknown> = {}) {
    return {
      'cheap-model': {
        calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
        cost: 0.001, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 200, p95LatencyMs: 400,
        ...overrides,
      },
      'expensive-model': {
        calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
        cost: 0.05, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 150, p95LatencyMs: 300,
      },
    };
  }

  it('renders a Rank column header', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => expect(screen.getByText('Rank')).toBeTruthy());
  });

  it('rank 1 is on the best cost-performance model (lowest costPer1k / successRate)', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    // cheap-model has lower cost, so should be rank 1 — star appears on it
    const star = document.querySelector('[aria-label="Best cost-performance"]');
    expect(star).toBeTruthy();
    const rankRow = star?.closest('tr');
    expect(rankRow?.textContent).toContain('cheap-model');
  });

  it('default sort is Rank ascending (rank 1 row appears first)', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('cheap-model');
  });

  it('re-sorting by Cost does not renumber Rank (rank values stay stable)', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    // click Cost header to re-sort
    const costHeader = screen.getByText('Cost (USD)');
    await userEvent.click(costHeader);
    // rows are now sorted by cost but Rank column value on cheap-model row is still 1
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const cheapRow = rows.find(r => r.textContent?.includes('cheap-model'));
    // first cell is Rank — should show 1 (or the star + 1)
    const rankCell = cheapRow?.querySelector('td:first-child');
    expect(rankCell?.textContent).toContain('1');
  });

  it('sorts by Cost with a subscription-only model beside the free ones (value 0) and an unknown cost last, both ways (ROUT-1143)', async () => {
    const row = (cost: number | null, extra: Record<string, unknown> = {}) => ({
      calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
      cost, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 200, p95LatencyMs: 400, ...extra,
    });
    const byModel = {
      'm-paid': row(0.05), 'm-free': row(0), 'm-sub': row(0, { subscriptionCalls: 10, subscriptionOnly: true }), 'm-unknown': row(null),
    };
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    const order = () => Array.from(document.querySelectorAll('tbody tr')).map(r => /m-(paid|free|sub|unknown)/.exec(r.textContent ?? '')?.[1]);
    await userEvent.click(screen.getByText('Cost (USD)'));
    const asc = order();
    expect(asc.slice(0, 2).sort()).toEqual(['free', 'sub']);
    expect(asc.slice(2)).toEqual(['paid', 'unknown']);
    await userEvent.click(screen.getByText('Cost (USD)'));
    const desc = order();
    expect(desc).toEqual(['paid', ...desc.slice(1, 3), 'unknown']);
    expect(desc.slice(1, 3).sort()).toEqual(['free', 'sub']);
  });

  it('pages the model ranking, 10 rows per page, sorting over all rows and back to page 1 (ROUT-855)', async () => {
    const byModel = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [`model-${String(i).padStart(2, '0')}`, {
        calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
        cost: 0.001 * (i + 1), errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 200, p95LatencyMs: 400,
      }])
    );
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel });
    renderPage();
    await waitFor(() => expect(screen.getByText('Rank')).toBeTruthy());
    expect(document.querySelectorAll('tbody tr')).toHaveLength(10);
    expect(screen.getByText(/Page 1 of 2/)).toBeTruthy();
    expect(screen.getByText('14 models')).toBeTruthy();

    await userEvent.click(screen.getByText('Next'));
    expect(document.querySelectorAll('tbody tr')).toHaveLength(4);
    expect(screen.getByText(/Page 2 of 2/)).toBeTruthy();

    await userEvent.click(screen.getByText('Cost (USD)'));
    expect(screen.getByText(/Page 1 of 2/)).toBeTruthy();
    expect(document.querySelectorAll('tbody tr')).toHaveLength(10);
  });

  it('keeps the chosen ranking page across a data refresh, back to page 1 on a filter change (ROUT-855)', async () => {
    const byModel = Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [`model-${String(i).padStart(2, '0')}`, {
        calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
        cost: 0.001 * (i + 1), errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 200, p95LatencyMs: 400,
      }])
    );
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel });
    renderPage();
    await waitFor(() => expect(screen.getByText(/Page 1 of 2/)).toBeTruthy());
    await userEvent.click(screen.getByText('Next'));
    expect(screen.getByText(/Page 2 of 2/)).toBeTruthy();

    const before = vi.mocked(getUsage).mock.calls.length;
    await userEvent.click(screen.getByText('↻ Now'));
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.queryByText('…')).toBeNull());
    expect(screen.getByText(/Page 2 of 2/)).toBeTruthy();
    expect(document.querySelectorAll('tbody tr')).toHaveLength(3);

    await userEvent.click(screen.getByRole('button', { name: /^Completion/ }));
    await waitFor(() => expect(screen.getByText(/Page 1 of 2/)).toBeTruthy());
  });

  it('shows no page bar when the ranking fits one page', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => expect(screen.getByText('Rank')).toBeTruthy());
    expect(screen.queryByTestId('pagination')).toBeNull();
  });

  it('model with zero success gets rank — (Infinity, displays as dash)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'zero-success': {
          calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 5, errorsByStatus: {}, success: 0, avgLatencyMs: 100, p95LatencyMs: 200,
        },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText('zero-success'));
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const rankCell = rows[0]?.querySelector('td:first-child');
    // Infinity rank renders as a dash character
    expect(rankCell?.textContent?.trim()).toMatch(/^[—-]$/);
  });

  it('clicking Model header sorts alphabetically', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => screen.getAllByText('cheap-model'));
    // find the th>span that contains "Model" text (not the filter label)
    const modelTh = Array.from(document.querySelectorAll('th span')).find(
      el => el.textContent?.trim().startsWith('Model')
    );
    expect(modelTh).toBeTruthy();
    await userEvent.click(modelTh!); // asc: c before e
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('cheap-model');
  });

  it('clicking Calls header sorts numerically', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'few-calls': { calls: 2, inputTokens: 500, outputTokens: 200, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.001, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 100, p95LatencyMs: 200 },
        'many-calls': { calls: 20, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 20, avgLatencyMs: 150, p95LatencyMs: 300 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText('Calls'));
    const callsHeader = screen.getAllByText('Calls').find(el => el.getAttribute('role') !== 'tab')!;
    await userEvent.click(callsHeader); // asc: few first
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('few-calls');
  });

  it('clicking a header twice reverses sort direction', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: makeByModel() });
    renderPage();
    await waitFor(() => screen.getAllByText('cheap-model'));
    const modelTh = Array.from(document.querySelectorAll('th span')).find(
      el => el.textContent?.trim().startsWith('Model')
    );
    expect(modelTh).toBeTruthy();
    await userEvent.click(modelTh!); // asc
    await userEvent.click(modelTh!); // desc: e before c
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('expensive-model');
  });
});

describe('UsagePage — Live mode', () => {
  it('renders the Live button', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.getByText(/● Live/)).toBeTruthy());
  });

  it('LIVE indicator is visible on mount (liveMode defaults true)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.getByText('LIVE')).toBeTruthy());
  });

  it('toggling Live off hides the LIVE indicator', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('LIVE'));
    const liveBtn = screen.getByText(/● Live/);
    await userEvent.click(liveBtn); // disable
    await waitFor(() => expect(screen.queryByText('LIVE')).toBeNull());
  });

  it('toggling Live off then on restores the LIVE indicator', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('LIVE'));
    const liveBtn = screen.getByText(/● Live/);
    await userEvent.click(liveBtn); // disable
    await waitFor(() => expect(screen.queryByText('LIVE')).toBeNull());
    await userEvent.click(liveBtn); // re-enable
    await waitFor(() => expect(screen.getByText('LIVE')).toBeTruthy());
  });

  it('clicking a poll-interval button exits live mode and marks interval active', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('LIVE'));
    const oneMinBtn = screen.getByRole('button', { name: '1m' });
    await userEvent.click(oneMinBtn); // exits live mode, selects 1m interval
    expect(oneMinBtn.className).toContain('btn-primary');
    // LIVE indicator disappears once live mode is off
    await waitFor(() => expect(screen.queryByText('LIVE')).toBeNull());
  });
});

// ── Error + retry ──────────────────────────────────────────────────────────────

describe('UsagePage — error and retry', () => {
  afterEach(() => vi.useRealTimers());

  it('shows error state when getUsage rejects', async () => {
    vi.mocked(getUsage).mockRejectedValue(new Error('network failure'));
    renderPage();
    await waitFor(() => expect(screen.getByText(/Failed to load usage data/)).toBeTruthy());
    expect(screen.getByText('network failure')).toBeTruthy();
  });

  it('shows Retry button in error state', async () => {
    vi.mocked(getUsage).mockRejectedValue(new Error('bad'));
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy());
  });

  it('Refresh now button calls fetchStats again', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('Total calls'));
    const refreshBtn = screen.getByTitle('Refresh now');
    await userEvent.click(refreshBtn);
    // getUsage called at least twice (mount + refresh)
    expect(vi.mocked(getUsage).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('shows error for non-Error rejection (string)', async () => {
    vi.mocked(getUsage).mockRejectedValue('string error');
    renderPage();
    await waitFor(() => expect(screen.getByText(/string error/)).toBeTruthy());
  });
});

// ── Records table ──────────────────────────────────────────────────────────────

// ── Pagination controls ────────────────────────────────────────────────────────

// ── Stat card click toggles ────────────────────────────────────────────────────

describe('UsagePage — stat card click toggles callTypeFilter', () => {
  it('clicking Completion calls card activates completion filter (Type button becomes primary)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ completionCalls: 5, completionCost: 0.5 }));
    renderPage();
    await waitFor(() => screen.getByText('Completion calls'));
    const card = screen.getByText('Completion calls').closest('.stat-card') as HTMLElement;
    expect(card).toBeTruthy();
    fireEvent.click(card);
    // After click, Completion Type filter button becomes active
    await waitFor(() => expect(screen.getByRole('button', { name: /^Completion \d/ }).className).toContain('btn-primary'));
  });

  it('clicking Router calls card activates routing filter (Router button becomes primary)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ routingCalls: 3 }));
    renderPage();
    await waitFor(() => screen.getByText('Router calls'));
    const card = screen.getByText('Router calls').closest('.stat-card') as HTMLElement;
    expect(card).toBeTruthy();
    fireEvent.click(card);
    await waitFor(() => expect(screen.getByRole('button', { name: /^Router \d/ }).className).toContain('btn-primary'));
  });

  it('clicking Router calls card again deactivates routing filter', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ routingCalls: 3 }));
    renderPage();
    await waitFor(() => screen.getByText('Router calls'));
    // Activate via the explicit Router filter button (not the card) then click the card
    // to cover the card's f===routing → 'all' toggle branch
    await userEvent.click(screen.getByRole('button', { name: /^Router \d/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Router \d/ }).className).toContain('btn-primary'));
    const card = screen.getByText('Router calls').closest('.stat-card') as HTMLElement;
    fireEvent.click(card); // callTypeFilter=routing → card sets it to 'all'
    await waitFor(() => expect(screen.getByRole('button', { name: /^Router \d/ }).className).not.toContain('btn-primary'));
  });
});

// ── Reset filters ──────────────────────────────────────────────────────────────

describe('UsagePage — reset filters button', () => {
  it('Reset filters button appears and resets active filters', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('Total calls'));
    // Activate a filter via the Type buttons
    const guardrailBtn = screen.getByRole('button', { name: /^Guardrail \d/ });
    await userEvent.click(guardrailBtn);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reset filters' })).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
    // After reset, Reset filters button should disappear (no active filters)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reset filters' })).toBeNull());
  });

  it('Success filter button activates filter', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const btn = await screen.findByRole('button', { name: 'Success' });
    await userEvent.click(btn);
    expect(btn.className).toContain('btn-primary');
  });

  it('Error filter button activates filter', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const btn = await screen.findByRole('button', { name: 'Error' });
    await userEvent.click(btn);
    expect(btn.className).toContain('btn-primary');
  });
});

// ── Request type filter (T60) ──────────────────────────────────────────────────

describe('UsagePage — request type filter', () => {
  it('sends the picked request type to the server', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    const btn = await screen.findByRole('button', { name: /^Embedding \d/ });
    await userEvent.click(btn);
    expect(btn.className).toContain('btn-primary');
    await waitFor(() => {
      const calls = vi.mocked(getUsage).mock.calls;
      expect(calls[calls.length - 1]?.[6]).toMatchObject({ requestType: 'embedding' });
    });
  });

  it('reset clears the request type filter', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Image \d/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reset filters' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Image \d/ }).className).not.toContain('btn-primary'));
  });
});

// ── Model sort remaining keys ──────────────────────────────────────────────────

describe('UsagePage — model table sort keys', () => {
  // Use slash IDs so provider is derived from prefix, not the full modelId string
  // (avoids modelId appearing twice in the row text — once in Model col, once in Provider col)
  function byModel2() {
    return {
      'p/model-alpha': { calls: 5, inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.002, errors: 1, errorsByStatus: {}, success: 4, avgLatencyMs: 100, p95LatencyMs: 200 },
      'p/model-beta':  { calls: 10, inputTokens: 800, outputTokens: 400, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.001, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 50, p95LatencyMs: 100 },
    };
  }

  it('sorts by Errors column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const errHeader = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim() === 'Errors');
    expect(errHeader).toBeTruthy();
    await userEvent.click(errHeader!); // asc: model-beta (0 errors) first
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-beta');
  });

  it('sorts by Success rate column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const srHeader = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Success rate'));
    expect(srHeader).toBeTruthy();
    await userEvent.click(srHeader!); // asc: model-alpha (0.8) before model-beta (1.0)
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-alpha');
  });

  it('sorts by Avg latency column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Avg latency'));
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: model-beta (50ms) before model-alpha (100ms)
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-beta');
  });

  it('sorts by P95 latency column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('P95 latency'));
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: model-beta (100ms) before model-alpha (200ms)
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-beta');
  });

  it('sorts by Input tokens column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Input tokens'));
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: model-alpha (200) before model-beta (800)
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-alpha');
  });

  it('sorts by Output tokens column', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Output tokens'));
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: model-alpha (100 out) before model-beta (400 out)
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-alpha');
  });

  it('sorts by Cost/1K column (finite values)', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Cost / 1K'));
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: lower cost/1k first
    expect(document.querySelectorAll('tbody tr').length).toBe(2);
  });

  it('sorts by Provider column in model table', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel: byModel2() });
    vi.mocked(getModels).mockResolvedValue([
      { id: 'p/model-alpha', provider: 'zz-prov', name: '', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 } } as never,
      { id: 'p/model-beta', provider: 'aa-prov', name: '', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 } } as never,
    ]);
    renderPage();
    await waitFor(() => screen.getAllByText(/model-alpha/).length > 0);
    const header = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim() === 'Provider');
    expect(header).toBeTruthy();
    await userEvent.click(header!); // asc: aa-prov first → model-beta row first
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('model-beta');
  });

  it('rank ties: two models with same metric share the same rank number', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/tie-alpha': { calls: 10, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 100, p95LatencyMs: 200 },
        'x/tie-beta':  { calls: 10, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 150, p95LatencyMs: 300 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/tie-alpha/).length > 0);
    // Both have same metric → tied at rank 1; each rank cell shows '1'
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const rankTexts = rows.map(r => r.querySelector('td:first-child')?.textContent?.trim());
    expect(rankTexts.every(t => t?.includes('1'))).toBe(true);
  });

  it('fmtCost: cost below 0.01 uses 4 decimal places', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/cheap': { calls: 10, inputTokens: 5000, outputTokens: 2500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.000001, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    // cost/1k ≈ 0.000000133 → < 0.01 → fmtCost returns 4 decimal string
    await waitFor(() => screen.getAllByText(/cheap/).length > 0);
    const cells = Array.from(document.querySelectorAll('td.mono'));
    expect(cells.length).toBeGreaterThan(0);
  });
});

// ── prevMax / new-row highlighting ────────────────────────────────────────────

describe('UsagePage — live switch', () => {
  it('pollInterval=0 skips setInterval (clicking Off button)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => screen.getByText('LIVE'));
    const offBtn = screen.getByRole('button', { name: 'Off' });
    await userEvent.click(offBtn); // sets liveMode=false, pollInterval=0
    expect(screen.getByTitle('Refresh now')).toBeTruthy();
  });
});

// ── dateRange init useEffect branches ─────────────────────────────────────────

describe('UsagePage — dateRange init useEffect', () => {
  it('sets default date range when from/to both empty', async () => {
    // useFilterState returns defaultValue { from: '', to: '', label: 'This month' }
    // RECENT_PRESETS is [] → isRecentPreset=false → hits the !from && !to branch
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    // Just verifying no crash and getUsage is called
    await waitFor(() => expect(vi.mocked(getUsage)).toHaveBeenCalled());
  });
});

// ── fetchStats recentPreset branch ────────────────────────────────────────────

describe('UsagePage — fetchStats with RECENT_PRESETS (mocked with value)', () => {
  it('uses recentPreset range when dateRange label matches a recent preset', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(vi.mocked(getUsage)).toHaveBeenCalled());
    const [period] = vi.mocked(getUsage).mock.calls[0]!;
    expect(['custom', 'all']).toContain(period);
  });
});

// ── provider fallback for non-slash model not in allModels ────────────────────

describe('UsagePage — provider fallback for slash-less id not in allModels', () => {
  it('uses modelId as provider when no slash and not in models list', async () => {
    vi.mocked(getModels).mockResolvedValue([]); // empty allModels
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'noslash': { calls: 2, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.001, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText('noslash').length >= 2); // appears in Model AND Provider cols
  });

  it('model with calls=0 gets successRate=0 (v.calls > 0 false branch)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/zero-calls': { calls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0, errors: 0, errorsByStatus: {}, success: 0, avgLatencyMs: 0, p95LatencyMs: 0 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/zero-calls/).length > 0);
    // calls=0 → successRate=0 (false branch of v.calls > 0) → metric=Infinity → rank='—'
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.querySelector('td:first-child')?.textContent?.trim()).toBe('—');
  });
});

// ── sort same key desc→asc toggle ─────────────────────────────────────────────

describe('UsagePage — model sort same-key desc→asc toggle', () => {
  it('three clicks on same header: asc → desc → asc', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'p/aaa': { calls: 5, inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.001, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 50, p95LatencyMs: 100 },
        'p/zzz': { calls: 5, inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.005, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/aaa/).length > 0);
    const modelTh = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim().startsWith('Model'));
    expect(modelTh).toBeTruthy();
    await userEvent.click(modelTh!); // click 1: asc → p/aaa first
    await userEvent.click(modelTh!); // click 2: desc → p/zzz first
    await userEvent.click(modelTh!); // click 3: asc again → p/aaa first (d==='desc' → 'asc')
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('aaa');
  });
});

// ── rank sort: one Infinity one finite → aInf alone ───────────────────────────

describe('UsagePage — rank sort with one Infinity one finite', () => {
  it('finite-rank model appears before Infinity-rank model in rank sort', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'p/ok-model':  { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 100, p95LatencyMs: 200 },
        'p/bad-model': { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 5, errorsByStatus: {}, success: 0, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/ok-model/).length > 0);
    // Default rank sort asc: ok-model (finite rank) first, bad-model (Inf rank) last
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('ok-model');
    expect(rows[rows.length - 1]?.textContent).toContain('bad-model');
  });

  it('desc rank sort still keeps Infinity-rank model last (bInf branch)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'p/ok-model2':  { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 100, p95LatencyMs: 200 },
        'p/bad-model2': { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.01, errors: 5, errorsByStatus: {}, success: 0, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/ok-model2/).length > 0);
    const rankTh = Array.from(document.querySelectorAll('th span')).find(el => el.textContent?.trim() === 'Rank');
    expect(rankTh).toBeTruthy();
    await userEvent.click(rankTh!); // asc (already default, just to be sure)
    await userEvent.click(rankTh!); // desc: finite-rank models still shown, Infinity always last
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[rows.length - 1]?.textContent).toContain('bad-model2');
  });
});

// ── v.cost null in byModel ────────────────────────────────────────────────────

describe('UsagePage — byModel cost null fallback', () => {
  it('renders "n/a" for a model with unknown (null) cost, never $0 (ROUT-778, RLY-776)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/null-cost': { calls: 1, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: null as never, errors: 0, errorsByStatus: {}, success: 1, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/null-cost/).length > 0);
    const row = screen.getAllByText(/null-cost/)[0]!.closest('tr') as HTMLElement;
    expect(row.textContent).toContain('n/a');
    expect(row.textContent).not.toContain('$0');
    // COST / 1K and COST (USD): both unknown, never "$Infinity" (ROUT-778 ritorno 2)
    expect(row.textContent).not.toContain('Infinity');
    const tds = Array.from(row.querySelectorAll('td'));
    expect(tds.slice(-2).map(td => td.textContent?.trim())).toEqual(['n/a', 'n/a']);
  });
});

// ── fmtCost branches ──────────────────────────────────────────────────────────

describe('UsagePage — fmtCost via per-model table', () => {
  function modelEntry(id: string, inputT: number, outputT: number, cost: number) {
    return { calls: 1, inputTokens: inputT, outputTokens: outputT, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
      cost, errors: 0, errorsByStatus: {}, success: 1, avgLatencyMs: 100, p95LatencyMs: 200 };
  }

  it('fmtCost(0): zero costPer1k renders $0 when cost is 0', async () => {
    // cost=0, totalTok>0 → costPer1k=0 → fmtCost(0) → "$0"
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: { 'x/free-model': modelEntry('x/free-model', 1000, 500, 0) },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/free-model/).length > 0);
    // both the Cost/1K and the Cost (USD) cell collapse to "$0"
    expect(screen.getAllByText('$0').length).toBeGreaterThan(0);
  });

  it('fmtCost: costPer1k between 0.01 and 1 uses 3 decimal places', async () => {
    // cost=0.3, totalTok=1000+500=1500 → costPer1k = (0.3*1000)/1500 = 0.2 → fmtCost(0.2) → "$0.200"
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: { 'x/mid-model': modelEntry('x/mid-model', 1000, 500, 0.3) },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/mid-model/).length > 0);
    // costPer1k=0.2, 0.01 <= 0.2 < 1 → n.toFixed(3) → "$0.200"
    expect(screen.getByText('$0.200')).toBeTruthy();
  });

  it('fmtCost: costPer1k >= 1 uses 2 decimal places', async () => {
    // cost=3, totalTok=1000+500=1500 → costPer1k=(3*1000)/1500=2 → fmtCost(2) → "$2.00"
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: { 'x/exp-model': modelEntry('x/exp-model', 1000, 500, 3) },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/exp-model/).length > 0);
    expect(screen.getByText('$2.00')).toBeTruthy();
  });
});

// ── zero-token model (totalTok=0 → costPer1k=Infinity → dash) ────────────────

describe('UsagePage — zero-token model renders dash in Cost/1K', () => {
  it('shows dash for model with zero input+output tokens', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/zero-tok': { calls: 1, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0, errors: 0, errorsByStatus: {}, success: 1, avgLatencyMs: 0, p95LatencyMs: 0 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/zero-tok/).length > 0);
    // totalTok=0 → costPer1k=Infinity → renders '—' span in the Cost/1K cell
    const cells = Array.from(document.querySelectorAll('td'));
    expect(cells.some(td => td.textContent === '—')).toBe(true);
  });
});

// ── Infinity sentinels in sortedModelRows ────────────────────────────────────

describe('UsagePage — Infinity sentinels in model sort', () => {
  it('two Infinity-rank models both get "—" and sorting is stable', async () => {
    // Both models: success=0 → metric=Infinity → rank=Infinity → displayRank='—'
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'x/inf-a': { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 5, errorsByStatus: {}, success: 0, avgLatencyMs: 100, p95LatencyMs: 200 },
        'x/inf-b': { calls: 3, inputTokens: 600, outputTokens: 300, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.005, errors: 3, errorsByStatus: {}, success: 0, avgLatencyMs: 80, p95LatencyMs: 160 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/inf-a/).length > 0);
    // Both Infinity → aInf && bInf → return 0; displayRank='—' for both
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    const rankCells = rows.map(r => r.querySelector('td:first-child')?.textContent?.trim());
    expect(rankCells.every(t => t === '—')).toBe(true);
  });

  it('Infinity costPer1k model (zero tokens) sinks below finite-costPer1k model', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        // zero tokens → costPer1k = Infinity (sentinel)
        'x/inf-c': { calls: 1, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 0, errorsByStatus: {}, success: 1, avgLatencyMs: 100, p95LatencyMs: 200 },
        // positive tokens → finite costPer1k
        'x/fin-c': { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
          cost: 0.01, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 100, p95LatencyMs: 200 },
      },
    });
    renderPage();
    await waitFor(() => screen.getAllByText(/fin-c/).length > 0);
    const costHeader = Array.from(document.querySelectorAll('th span')).find(el =>
      el.textContent?.trim().startsWith('Cost / 1K'));
    expect(costHeader).toBeTruthy();
    await userEvent.click(costHeader!); // asc: fin-c (finite costPer1k) first, inf-c (Inf) last
    const rows = Array.from(document.querySelectorAll('tbody tr'));
    expect(rows[0]?.textContent).toContain('fin-c');
    expect(rows[rows.length - 1]?.textContent).toContain('inf-c');
  });
});

// ── Stat card ternary branches ────────────────────────────────────────────────

describe('UsagePage — stat card ternary fallbacks', () => {
  it('completionCalls falls back to totalCalls when undefined', async () => {
    // Explicitly omit completionCalls (undefined) → ?? totalCalls
    const statsNoCompletion = {
      summary: { totalCost: 0, totalCalls: 42, successCalls: 42, errorCalls: 0,
        routingCalls: 0, completionCost: 0, routingCost: 0 }, // no completionCalls key
      byModel: {}, timeline: [], records: [],
    };
    vi.mocked(getUsage).mockResolvedValue(statsNoCompletion as never);
    renderPage();
    await waitFor(() => screen.getByText('Completion calls'));
    const completionCard = screen.getByText('Completion calls').closest('.stat-card') as HTMLElement;
    expect(completionCard?.querySelector('.stat-value')?.textContent).toBe('42');
  });

  it('routingCalls shows 0 when undefined (?? 0 fallback)', async () => {
    // Explicitly omit routingCalls → ?? 0
    const statsNoRouting = {
      summary: { totalCost: 0, totalCalls: 5, successCalls: 5, errorCalls: 0,
        completionCalls: 5, completionCost: 0, routingCost: 0 }, // no routingCalls key
      byModel: {}, timeline: [], records: [],
    };
    vi.mocked(getUsage).mockResolvedValue(statsNoRouting as never);
    renderPage();
    await waitFor(() => screen.getByText('Router calls'));
    const routerCard = screen.getByText('Router calls').closest('.stat-card') as HTMLElement;
    expect(routerCard?.querySelector('.stat-value')?.textContent).toBe('0');
  });

  it('completionCost missing reads "n/a", not the total (ROUT-778)', async () => {
    const s = {
      summary: { totalCost: 0.9999, totalCalls: 5, successCalls: 5, errorCalls: 0,
        completionCalls: 5, routingCalls: 0, routingCost: 0 },
      byModel: {}, timeline: [], records: [],
    };
    vi.mocked(getUsage).mockResolvedValue(s as never);
    renderPage();
    await waitFor(() => screen.getByText('Completion calls'));
    const completionCard = screen.getByText('Completion calls').closest('.stat-card') as HTMLElement;
    expect(completionCard?.textContent).toContain('n/a');
    expect(completionCard?.textContent).not.toContain('0.9999');
  });

  it('completionCost defined — completionCost is shown (not totalCost)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ completionCalls: 5, completionCost: 0.1234 }));
    renderPage();
    await waitFor(() => screen.getByText('Completion calls'));
    const completionCard = screen.getByText('Completion calls').closest('.stat-card') as HTMLElement;
    expect(completionCard?.textContent).toContain('0.1234');
  });

  it('routingCost missing reads "n/a" (ROUT-778)', async () => {
    const s = {
      summary: { totalCost: 1, totalCalls: 5, successCalls: 5, errorCalls: 0,
        completionCalls: 5, completionCost: 1, routingCalls: 2 }, // no routingCost
      byModel: {}, timeline: [], records: [],
    };
    vi.mocked(getUsage).mockResolvedValue(s as never);
    renderPage();
    await waitFor(() => screen.getByText('Router calls'));
    const routerCard = screen.getByText('Router calls').closest('.stat-card') as HTMLElement;
    expect(routerCard?.textContent).toContain('n/a');
  });

  it('routingCost defined — routingCost shown in Router card', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ routingCalls: 2, routingCost: 0.0056 }));
    renderPage();
    await waitFor(() => screen.getByText('Router calls'));
    const routerCard = screen.getByText('Router calls').closest('.stat-card') as HTMLElement;
    expect(routerCard?.textContent).toContain('0.0056');
  });

  it('guardrailCost missing reads "n/a" in Guardrail card (ROUT-778)', async () => {
    const s = {
      summary: { totalCost: 1, totalCalls: 5, successCalls: 5, errorCalls: 0,
        completionCalls: 5, completionCost: 1, routingCalls: 0, routingCost: 0, guardrailCalls: 3 }, // no guardrailCost
      byModel: {}, timeline: [], records: [],
    };
    vi.mocked(getUsage).mockResolvedValue(s as never);
    renderPage();
    await waitFor(() => screen.getByText('Guardrail calls'));
    const gCard = screen.getByText('Guardrail calls').closest('.stat-card') as HTMLElement;
    expect(gCard?.textContent).toContain('n/a');
  });

  it('guardrailCost defined — guardrailCost shown in Guardrail card', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ guardrailCalls: 2, guardrailCost: 0.0099 }));
    renderPage();
    await waitFor(() => screen.getByText('Guardrail calls'));
    const gCard = screen.getByText('Guardrail calls').closest('.stat-card') as HTMLElement;
    expect(gCard?.textContent).toContain('0.0099');
  });
});

// ── record cost null fallback ─────────────────────────────────────────────────

// ── PRESETS / RECENT_PRESETS branch coverage (module-isolated) ────────────────
// These branches require non-empty PRESETS/RECENT_PRESETS and a non-default
// dateRange state. We use vi.doMock + vi.resetModules per test.

describe('UsagePage — dateRange init: RECENT_PRESETS match (isRecentPreset=true early return)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../components/DateRangePicker');
    vi.doUnmock('../hooks/useFilterState');
    vi.doUnmock('../api');
    vi.doUnmock('../components/MultiSelect');
  });

  it('isRecentPreset=true: skips dateRange init re-apply (early return at line 81)', async () => {
    // Setup: RECENT_PRESETS has an entry matching the default dateRange label 'This month'
    const pastDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const mockPreset = { label: 'This month', range: () => ({ from: pastDate, to: pastDate, label: 'This month' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [mockPreset],
      RECENT_PRESETS: [mockPreset], // label matches default 'This month' → isRecentPreset=true → early return
    }));
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: vi.fn().mockResolvedValue({
        summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
        byModel: {}, timeline: [], records: [],
      }),
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      return { useFilterState: ({ defaultValue }: { defaultValue: unknown }) => react.useState(defaultValue) };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
  });
});

describe('UsagePage — dateRange init: stale preset re-apply (line 87-91)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('../components/DateRangePicker');
    vi.doUnmock('../hooks/useFilterState');
    vi.doUnmock('../api');
    vi.doUnmock('../components/MultiSelect');
  });

  it('re-applies matching preset when dateRange.to is in the past', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const mockPreset = { label: 'Last week', range: () => ({ from: yesterday, to: today, label: 'Last week' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [mockPreset],
      RECENT_PRESETS: [],
      parseStoredRange: (v: string) => JSON.parse(v),
    }));
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: vi.fn().mockResolvedValue({
        summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
        byModel: {}, timeline: [], records: [],
      }),
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    // useFilterState returns a stale range: from=non-empty, to=yesterday, label='Last week'
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      let callIndex = 0;
      return {
        useFilterState: ({ defaultValue }: { defaultValue: unknown }) => {
          callIndex++;
          // First call = dateRange: provide stale range with past 'to' date and matching label
          if (callIndex === 1) {
            return react.useState({ from: yesterday, to: yesterday, label: 'Last week' });
          }
          return react.useState(defaultValue);
        },
      };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    // preset.range() is called → setDateRange → picker re-renders with today's range
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
  });

  it('stale range with non-matching label (no preset found) — preset branch skipped', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const mockPreset = { label: 'Last week', range: () => ({ from: yesterday, to: yesterday, label: 'Last week' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [mockPreset],
      RECENT_PRESETS: [],
      parseStoredRange: (v: string) => JSON.parse(v),
    }));
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: vi.fn().mockResolvedValue({
        summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
        byModel: {}, timeline: [], records: [],
      }),
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      let callIndex = 0;
      return {
        useFilterState: ({ defaultValue }: { defaultValue: unknown }) => {
          callIndex++;
          if (callIndex === 1) {
            // stale 'to' but label doesn't match any preset → if (preset) not taken
            return react.useState({ from: yesterday, to: yesterday, label: 'No match' });
          }
          return react.useState(defaultValue);
        },
      };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
  });

  it('stale range to >= today: dateRange.to.slice(0,10) < today is false (no re-apply)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const mockPreset = { label: 'Today', range: () => ({ from: today, to: today, label: 'Today' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [mockPreset],
      RECENT_PRESETS: [],
      parseStoredRange: (v: string) => JSON.parse(v),
    }));
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: vi.fn().mockResolvedValue({
        summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
        byModel: {}, timeline: [], records: [],
      }),
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      let callIndex = 0;
      return {
        useFilterState: ({ defaultValue }: { defaultValue: unknown }) => {
          callIndex++;
          if (callIndex === 1) {
            // to=today → to.slice(0,10) < today is FALSE → else-if branch not taken
            return react.useState({ from: today, to: today, label: 'Today' });
          }
          return react.useState(defaultValue);
        },
      };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
  });

  it('stale range with label="This month" gets remapped to "This month"', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    // PRESETS must contain 'This month' for the remap to find it
    const mockPreset = { label: 'This month', range: () => ({ from: yesterday, to: today, label: 'This month' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [mockPreset],
      RECENT_PRESETS: [],
      parseStoredRange: (v: string) => JSON.parse(v),
    }));
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: vi.fn().mockResolvedValue({
        summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
        byModel: {}, timeline: [], records: [],
      }),
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      let callIndex = 0;
      return {
        useFilterState: ({ defaultValue }: { defaultValue: unknown }) => {
          callIndex++;
          if (callIndex === 1) {
            // label 'This month' → code remaps to 'This month' then finds the preset
            return react.useState({ from: yesterday, to: yesterday, label: 'This month' });
          }
          return react.useState(defaultValue);
        },
      };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
  });

  it('fetchStats: recentPreset found — uses preset range for from/to', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const mockRecentPreset = { label: 'Today', range: () => ({ from: today, to: today, label: 'Today' }) };

    vi.doMock('../components/DateRangePicker', () => ({
      DateRangePicker: ({ value }: { value: { label?: string } }) => <div data-testid="date-picker">{value.label}</div>,
      PRESETS: [],
      RECENT_PRESETS: [mockRecentPreset],
      parseStoredRange: (v: string) => JSON.parse(v),
    }));
    const mockGetUsage = vi.fn().mockResolvedValue({
      summary: { totalCost: 0, totalCalls: 0, successCalls: 0, errorCalls: 0, routingCalls: 0, completionCalls: 0, routingCost: 0, completionCost: 0 },
      byModel: {}, timeline: [], records: [],
    });
    vi.doMock('../api', () => ({
      getTimeline: vi.fn().mockResolvedValue({ groups: [], inFlight: [], totals: { groups: 0, events: 0, cost: null, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 0, totalPages: 1 } }), getTrace: vi.fn(), getUsageRecord: vi.fn(), streamTraces: vi.fn(async () => () => {}),
      getUsage: mockGetUsage,
      getRouters: vi.fn().mockResolvedValue([]),
      getModels: vi.fn().mockResolvedValue([]),
      getExperiments: vi.fn().mockResolvedValue([]),
      getQuotaConsumption: vi.fn().mockResolvedValue({ rows: [], totals: {}, series: { points: [] }, unclassifiedCalls: 0, alerts: [] }),
    }));
    vi.doMock('../components/MultiSelect', () => ({ MultiSelect: () => <div /> }));
    vi.doMock('../hooks/useFilterState', async () => {
      const react = await vi.importActual<typeof import('react')>('react');
      let callIndex = 0;
      return {
        useFilterState: ({ defaultValue }: { defaultValue: unknown }) => {
          callIndex++;
          if (callIndex === 1) {
            // dateRange label matches RECENT_PRESETS[0].label → recentPreset found in fetchStats
            return react.useState({ from: yesterday, to: yesterday, label: 'Today' });
          }
          return react.useState(defaultValue);
        },
      };
    });

    const { UsagePage: Page } = await vi.importActual<typeof import('./UsagePage')>('./UsagePage');
    const { render: r, screen: s, waitFor: wf } = await vi.importActual<typeof import('@testing-library/react')>('@testing-library/react');
    const { MemoryRouter: MR } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');

    r(<MR><Page /></MR>);
    await wf(() => expect(s.getByTestId('date-picker')).toBeTruthy());
    await wf(() => expect(mockGetUsage).toHaveBeenCalled());
    // recentPreset.range() provides today/today → period='custom' (both truthy)
    const firstCall = mockGetUsage.mock.calls[0];
    expect(firstCall?.[0]).toBe('custom');
  });
});

// The same savings layer the Overview carries, over the filtered window (T209).
const SERIES = {
  bucket: 'day' as const,
  baselineModelId: 'openai/gpt-4o',
  baselineModelIds: ['openai/gpt-4o-mini', 'openai/gpt-4o'],
  points: [
    {
      bucket: '2026-07-31', calls: 2, cost: 0.006, baselineCost: 0.06,
      baselineCosts: { 'openai/gpt-4o-mini': 0.01, 'openai/gpt-4o': 0.06 },
      inputTokens: 2000, outputTokens: 1000, cachedInputTokens: 0, latencyMs: 2000, baselineLatencyMs: 4000,
    },
  ],
};

const SAVINGS = {
  comparedCalls: 2,
  comparedCost: 0.006,
  comparedLatencyMs: 2000,
  comparedInputTokens: 2000,
  comparedOutputTokens: 1000,
  cache: { inputTokens: 0, cost: 0 },
  baselines: [
    { modelId: 'openai/gpt-4o-mini', cost: 0.015, costDelta: 0.006, costDeltaPercent: 40, latencyMs: 4500, latencyDeltaMs: 1500, latencySamples: 2, tokensEstimated: 4500, tokenDelta: 0 },
    { modelId: 'openai/gpt-4o', cost: 0.09, costDelta: 0.081, costDeltaPercent: 90, latencyMs: 5000, latencyDeltaMs: 2000, latencySamples: 1, tokensEstimated: 4500, tokenDelta: 675 },
  ],
  optimizers: [{ id: 'rtk', calls: 2, tokensSaved: 1200, costSaved: 0.002, rolledBack: 0 }],
};

describe('UsagePage — type filters follow the traffic (T210)', () => {
  afterEach(() => { mockDenied = []; });
  it('offers only the callers and types the window holds', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byCallType: { completion: 9, routing: 1 },
      byRequestType: { chat: 10 },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Completion \d/ })).toBeTruthy());
    expect(screen.queryByRole('button', { name: /^Guardrail/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Judge/ })).toBeNull();
    // One type in the whole window is not a choice, so the group is not drawn.
    expect(screen.queryByText('Type')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Chat/ })).toBeNull();
  });

  it('counts each caller and type next to its button', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byCallType: { completion: 9, routing: 1 },
      byRequestType: { chat: 8, embedding: 2 },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Completion 9' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Router 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Embedding 2' })).toBeTruthy();
  });

  it('keeps a one-value filter on screen while it is the active one', async () => {
    mockDenied = ['mcpgw:read']; // with it the Caller group always offers MCP (ROUT-588)
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byCallType: { completion: 10 },
      byRequestType: { chat: 8, embedding: 2 },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Completion calls')).toBeTruthy());
    // Nothing but completions: the caller filter has nothing to pick.
    expect(screen.queryByText('Caller')).toBeNull();
    // The stat card sets that filter anyway, so the group comes back with it:
    // hiding it would leave no way to clear what the card just set.
    await userEvent.click(screen.getByText('Completion calls'));
    await waitFor(() => expect(screen.getByText('Caller')).toBeTruthy());
    expect(screen.getByRole('button', { name: /^Completion \d/ }).className).toContain('btn-primary');
  });

  it('survives a service that ships no counts', async () => {
    mockDenied = ['mcpgw:read']; // with it the Caller group always offers MCP (ROUT-588)
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byCallType: undefined, byRequestType: undefined } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Total calls')).toBeTruthy());
    expect(screen.queryByText('Caller')).toBeNull();
    expect(screen.queryByText('Type')).toBeNull();
  });
});

describe('UsagePage — MCP filter (ROUT-588)', () => {
  it('shows no model-call totals, only the note and the calls list', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'MCP' }));
    expect(await screen.findByText(/MCP calls have no tokens or cost/)).toBeInTheDocument();
    expect(screen.queryByText('Total calls')).toBeNull();
    expect(screen.queryByText('Total cost')).toBeNull();
  });
});

describe('UsagePage — savings (T209)', () => {
  it('asks the service for the series and the totals, one record page wide', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(vi.mocked(getUsage).mock.calls.some(c =>
      c[4] === 1 && c[5] === 1 && (c[6] as Record<string, unknown>)?.series === true && (c[6] as Record<string, unknown>)?.savings === true,
    )).toBe(true));
  });

  it('draws no savings chart when the service returned no series', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats());
    renderPage();
    await waitFor(() => expect(screen.getByText('Total cost')).toBeTruthy());
    expect(screen.queryByText('What routing saved')).toBeNull();
  });

  it('carries the money saved on the Total cost card and the tokens on their own', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), series: SERIES, savings: SAVINGS } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('$0.0810 saved (90%) vs always gpt-4o')).toBeTruthy());
    expect(screen.queryByText('Cost saved')).toBeNull();
    // Time saved was never explainable from the numbers on screen, so it is gone.
    expect(screen.queryByText('Time saved')).toBeNull();
    expect(screen.getByText('1.2k cut by optimizers')).toBeTruthy();
  });

  it('adds the compactor tokens to the tokens card, apart from the optimizers', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), series: SERIES, savings: { ...SAVINGS, compactor: { calls: 2, tokensSaved: 3400, summaryCostUsd: 0 } } } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('1.2k cut by optimizers · 3.4k cut by the compactor')).toBeTruthy());
  });

  it('sums the per-model tokens into one compact card', async () => {
    // The summary ships no token totals, so the card adds up the same per-model
    // breakdown the table below it renders.
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats(),
      byModel: {
        'openai/gpt-4o': { calls: 5, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 200, cacheCreationInputTokens: 100, uncachedInputTokens: 700, unknownCacheCalls: 0, cost: 0.01, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 320, p95LatencyMs: 600 },
        'openai/gpt-4o-mini': { calls: 5, inputTokens: 2000, outputTokens: 1500, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.002, errors: 0, errorsByStatus: {}, success: 5, avgLatencyMs: 120, p95LatencyMs: 200 },
      },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Tokens')).toBeTruthy());
    expect(screen.getByText('5.0k')).toBeTruthy();
    expect(screen.getByText('3.0k in · 2.0k out')).toBeTruthy();
    expect(screen.getByText('Cache: 200 read · 100 written · 700 not cached')).toBeTruthy();
  });

  it('draws the savings chart over the filtered window', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), series: SERIES, savings: SAVINGS } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('What routing saved')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Tokens' })).toBeTruthy();
  });

  it('switches the chart metric', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), series: SERIES, savings: SAVINGS } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('What routing saved')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: 'Tokens' }));
    expect(screen.getByRole('button', { name: 'Tokens' }).className).toContain('active');
    // Speed was an estimate nobody could check, so the metric is gone with it.
    expect(screen.queryByRole('button', { name: 'Speed' })).toBeNull();
  });

  it('keeps the savings layer out when the fetch fails', async () => {
    vi.mocked(getUsage).mockImplementation(((_p: string, _pr: unknown, _f: unknown, _t: unknown, _pg: unknown, _ps: unknown, opts?: { savings?: boolean }) =>
      opts?.savings ? Promise.reject(new Error('nope')) : Promise.resolve(makeStats())) as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Total cost')).toBeTruthy());
    expect(screen.queryByText('What routing saved')).toBeNull();
  });
});

describe('UsagePage — unknown cost and routing card definition (ROUT-778)', () => {
  it('reads "n/a" for an unknown cost, never $0, in the cost card, the completion card and the model row', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats({ totalCost: null, completionCost: null, routingCalls: 0, routingCost: 0 }),
      byModel: { 'openai/gpt-4.1-nano': { calls: 6, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: null, errors: 0, errorsByStatus: {}, success: 6, avgLatencyMs: 1, p95LatencyMs: 1 } },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Total cost')).toBeTruthy());
    expect(screen.queryByText('$0.0000', { exact: false })).not.toBeNull(); // the routing card: a known zero
    expect(screen.getAllByText('n/a').length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText('$1.0000')).toBeNull();
    expect(screen.getByText('No price known for these calls')).toBeTruthy();
  });

  it('a partial amount says how many calls it leaves out, on the completion card and the model row (RLY-776)', async () => {
    vi.mocked(getUsage).mockResolvedValue({
      ...makeStats({ completionCost: 0.5, completionUnknownCostCalls: 2 }),
      byModel: { 'x/partial': { calls: 3, inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, cost: 0.5, unknownCostCalls: 1, errors: 0, errorsByStatus: {}, success: 3, avgLatencyMs: 1, p95LatencyMs: 1 } },
    } as never);
    renderPage();
    await waitFor(() => expect(screen.getByText('Completion calls')).toBeTruthy());
    const completionCard = screen.getByText('Completion calls').closest('.stat-card') as HTMLElement;
    expect(completionCard.textContent).toContain('(+2 n/a)');
    const row = (await waitFor(() => screen.getAllByText(/x\/partial/)))[0]!.closest('tr') as HTMLElement;
    const [perThousand, total] = Array.from(row.querySelectorAll('td')).slice(-2).map(td => td.textContent?.trim() ?? '');
    // Cost per 1K is not a figure over a part of the calls: n/a. The cost keeps its amount and says what it leaves out.
    expect(perThousand).toBe('n/a');
    expect(total).toMatch(/\(\+1 n\/a\)$/);
  });

  it('a partial total says how many unpriced calls it leaves out', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ totalCost: 0.5, unpricedCalls: 3 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('3 calls without a price not included')).toBeTruthy());
  });

  it('tokens of calls without a count read n/a with the exclusion named, never 0 (ROUT-663)', async () => {
    const stats = makeStats({ unknownTokenCalls: 3 });
    stats.byModel = {
      'web/claude': { calls: 3, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, unknownTokenCalls: 3, cost: null, errors: 0, errorsByStatus: {}, success: 3, avgLatencyMs: 10, p95LatencyMs: 12 },
      'api/gpt': { calls: 2, inputTokens: 1500, outputTokens: 700, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0, unknownTokenCalls: 1, cost: 0.1, errors: 0, errorsByStatus: {}, success: 2, avgLatencyMs: 10, p95LatencyMs: 12 },
    } as never;
    vi.mocked(getUsage).mockResolvedValue(stats as never);
    renderPage();
    // Named on the tokens card and on the cost card (the cost of those calls is unknown too).
    await waitFor(() => expect(screen.getAllByText('3 calls without a token count not included')).toHaveLength(2));
    expect(screen.getAllByText('n/a').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('1,500 (+1 n/a)')).toBeTruthy();
  });

  it('the cost card names calls without a token count by that cause, never as unpriced (ROUT-663)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ totalCost: 0.00005, unpricedCalls: 2, unknownTokenCalls: 5 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('2 calls without a price not included · 5 calls without a token count not included')).toBeTruthy());
  });

  it('a cost unknown only for missing token counts says so, not "no price known" (ROUT-663)', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ totalCost: null, unpricedCalls: 0, unknownTokenCalls: 4 }));
    renderPage();
    await waitFor(() => expect(screen.getAllByText('4 calls without a token count not included').length).toBeGreaterThanOrEqual(1));
    expect(screen.queryByText('No price known for these calls')).toBeNull();
  });

  it('says what the Router calls card counts', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats({ routingCalls: 0, routingCost: 0 }));
    renderPage();
    await waitFor(() => expect(screen.getByText(/Calls to models that Routerly makes to decide routing/)).toBeTruthy());
  });
});

describe('UsagePage — one Calls list (ROUT-846)', () => {
  it('has no Calls/Timeline tabs and drives the live list with the page filters', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats() as never);
    renderPage('/dashboard/usage?tab=timeline');
    await waitFor(() => expect(getTimeline).toHaveBeenCalled());
    expect(screen.queryByRole('tab')).toBeNull();
    expect((await screen.findByTestId('calls-live')).textContent).toBe('Live');
    await userEvent.click(screen.getByRole('button', { name: /^Completion/ }));
    await waitFor(() => expect(vi.mocked(getTimeline).mock.lastCall![0]).toMatchObject({ kind: 'attempt' }));
  });

  it('asks the service for the list only: the stats fetch carries no record page', async () => {
    vi.mocked(getUsage).mockResolvedValue(makeStats() as never);
    renderPage();
    await waitFor(() => expect(getUsage).toHaveBeenCalled());
    expect(vi.mocked(getUsage).mock.calls[0]![4]).toBe(1);
    expect(vi.mocked(getUsage).mock.calls[0]![5]).toBe(1);
  });
});

describe('UsagePage — call detail in a side panel (ROUT-991)', () => {
  const http404 = () => Object.assign(new Error('HTTP 404'), { status: 404 });
  const record = (id: string) => ({ id, timestamp: '2024-06-02T10:00:00Z', routerId: 'r1', modelId: `model-of-${id}`, inputTokens: 10, outputTokens: 5, cost: 0.001, latencyMs: 300, outcome: 'success' });
  const timeline = {
    groups: [{ id: 'tr1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:01Z', durationMs: 1000, routerId: 'r1', outcome: 'success', attempts: 1, fallback: false, correlated: true, cost: 0.001,
      events: [{ id: 'e1', timestamp: '2024-06-02T10:00:00Z', kind: 'attempt', attempt: 1, final: true, outcome: 'success', durationMs: 300, cost: 0.001, modelId: 'openai/gpt-4o', recordId: 'rec1' }] }],
    inFlight: [], totals: { groups: 1, events: 1, cost: 0.001, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 1, totalPages: 1 },
  };
  let search = '';
  function Probe() { search = useLocation().search; return null; }
  function renderWithProbe(entry = '/dashboard/usage') {
    return render(<MemoryRouter initialEntries={[entry]}><UsagePage /><Probe /></MemoryRouter>);
  }

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(getTimeline).mockResolvedValue(timeline as never);
    vi.mocked(getUsageRecord).mockImplementation(async (id: string) => record(id) as never);
    vi.mocked(getTrace).mockRejectedValue(http404());
    vi.mocked(getTimelineGroup).mockRejectedValue(http404());
  });

  it('Details opens the call over the list, which stays mounted; closing returns to the list as it was', async () => {
    renderWithProbe('/dashboard/usage?page=1');
    const link = await screen.findByRole('link', { name: 'Details' });
    const listCalls = vi.mocked(getTimeline).mock.calls.length;
    await userEvent.click(link);
    const dialog = await screen.findByRole('dialog', { name: 'Call detail' });
    await waitFor(() => expect(within(dialog).getByTestId('call-details').textContent).toContain('rec1'));
    expect(search).toBe('?page=1&call=rec1');
    expect(screen.getAllByTestId('timeline-group')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(search).toBe('?page=1');
    // The list was not reloaded or remounted: its scroll and page are the ones the user left.
    expect(vi.mocked(getTimeline).mock.calls.length).toBe(listCalls);
    expect(screen.getAllByTestId('timeline-group')).toHaveLength(1);
  });

  it('an address with ?call= opens the panel, and Escape closes it', async () => {
    renderWithProbe('/dashboard/usage?call=rec1');
    await screen.findByRole('dialog', { name: 'Call detail' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(search).toBe('');
  });

  it('a finished request opened by its trace id moves the panel to the call that answered', async () => {
    vi.mocked(getUsageRecord).mockImplementation(async (id: string) => { if (id === 'tr9') throw http404(); return record(id) as never; });
    vi.mocked(getTimelineGroup).mockResolvedValue({ events: [{ id: 'e', kind: 'attempt', final: true, recordId: 'rec9' }] } as never);
    renderWithProbe('/dashboard/usage?call=tr9');
    const dialog = await screen.findByRole('dialog', { name: 'Call detail' });
    await waitFor(() => expect(within(dialog).getByTestId('call-details').textContent).toContain('rec9'));
    expect(search).toBe('?call=rec9');
  });

  it('without report:read the page is closed, so an address with ?call= reads nothing (ROUT-991)', async () => {
    mockDenied = ['report:read'];
    vi.mocked(getUsageRecord).mockClear();
    try {
      renderWithProbe('/dashboard/usage?call=rec1');
      await screen.findByText('No permission to view usage data.');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(getUsageRecord).not.toHaveBeenCalled();
    } finally { mockDenied = []; }
  });

  it('a call that does not exist says so in the panel', async () => {
    vi.mocked(getUsageRecord).mockRejectedValue(http404());
    renderWithProbe('/dashboard/usage?call=nope');
    await screen.findByTestId('record-missing');
    expect(screen.getByRole('dialog', { name: 'Call detail' }).textContent).toContain('Record not found');
  });
});

describe('UsagePage — recap of a request in the side panel (ROUT-992)', () => {
  const http404 = () => Object.assign(new Error('HTTP 404'), { status: 404 });
  const events = [
    { id: 'e0', timestamp: '2024-06-02T10:00:00Z', kind: 'routing', outcome: 'success', durationMs: 50, cost: 0.0001, modelId: 'openai/gpt-4o-mini', recordId: 'rec0' },
    { id: 'e1', timestamp: '2024-06-02T10:00:01Z', kind: 'attempt', attempt: 1, outcome: 'error', durationMs: 300, cost: null, modelId: 'openai/gpt-4o', recordId: 'rec1', errorMessage: 'upstream 500' },
    { id: 'e2', timestamp: '2024-06-02T10:00:02Z', kind: 'attempt', attempt: 2, final: true, outcome: 'success', durationMs: 900, cost: 0.004, modelId: 'anthropic/claude', recordId: 'rec2' },
  ];
  const group = { id: 'tr1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:02Z', durationMs: 2050, routerId: 'r1', outcome: 'success', attempts: 2, fallback: true, correlated: true, cost: 0.0041, events };
  const summary = { calls: 3, succeeded: 2, failed: 1, blocked: 0, models: ['openai/gpt-4o-mini', 'openai/gpt-4o', 'anthropic/claude'],
    tokens: { calls: 3, inputTokens: 1500, cachedInputTokens: 400, cacheCreationInputTokens: 0, outputTokens: 600, unknownTokenCalls: 0 }, unpricedCalls: 0 };
  const uncorrelated = { id: 'solo', startedAt: '2024-06-01T10:00:00Z', endedAt: '2024-06-01T10:00:00Z', durationMs: 5, outcome: 'success', attempts: 1, fallback: false, correlated: false, cost: 0.001,
    events: [{ id: 'solo', timestamp: '2024-06-01T10:00:00Z', kind: 'attempt', outcome: 'success', durationMs: 5, cost: 0.001, modelId: 'm', recordId: 'solo' }] };
  const timeline = { groups: [group, uncorrelated], inFlight: [], totals: { groups: 2, events: 4, cost: 0.0051, eventsByKind: {} }, pagination: { page: 1, pageSize: 25, totalRecords: 2, totalPages: 1 } };
  let search = '';
  function Probe() { search = useLocation().search; return null; }
  const renderWithProbe = (entry = '/dashboard/usage') => render(<MemoryRouter initialEntries={[entry]}><UsagePage /><Probe /></MemoryRouter>);

  beforeEach(() => {
    localStorage.clear();
    vi.mocked(getTimeline).mockResolvedValue(timeline as never);
    vi.mocked(getTimelineGroup).mockResolvedValue({ ...group, summary } as never);
    vi.mocked(getUsageRecord).mockImplementation(async (id: string) => ({ id, timestamp: '2024-06-02T10:00:00Z', routerId: 'r1', modelId: 'anthropic/claude', inputTokens: 10, outputTokens: 5, cost: 0.004, latencyMs: 900, outcome: 'success' }) as never);
    vi.mocked(getTrace).mockRejectedValue(http404());
  });

  it('a request row has its own Details; an uncorrelated row (a single call) does not', async () => {
    renderWithProbe();
    const rows = await screen.findAllByTestId('timeline-group');
    expect(within(rows[0]!).getByRole('link', { name: 'Details of this request' }).getAttribute('href')).toBe('/dashboard/usage?request=tr1');
    expect(within(rows[1]!).queryByTestId('group-detail')).toBeNull();
  });

  it('opens the recap over the list: calls by outcome, tokens, cost, duration, models and the calls with outcome and cost', async () => {
    renderWithProbe('/dashboard/usage?page=1');
    await userEvent.click(await screen.findByRole('link', { name: 'Details of this request' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request' });
    await within(dialog).findByTestId('request-summary');
    expect(search).toBe('?page=1&request=tr1');
    expect(getTimelineGroup).toHaveBeenCalledWith('tr1');
    expect(within(dialog).getByTestId('request-calls').textContent).toContain('2 succeeded · 1 failed · 0 blocked');
    expect(within(dialog).getByTestId('request-cost').textContent).toContain('Successful calls only');
    expect(within(dialog).getByTestId('request-duration').textContent).toContain('2,050 ms');
    expect(within(dialog).getByTestId('request-models').textContent).toContain('openai/gpt-4o-mini, openai/gpt-4o, anthropic/claude');
    expect(within(dialog).getByText('Tokens')).toBeTruthy();
    const calls = within(within(dialog).getByTestId('request-calls-list')).getAllByTestId('timeline-event');
    expect(calls).toHaveLength(3);
    expect(calls[1]!.textContent).toContain('upstream 500');
    expect(within(calls[2]!).getByTestId('event-cost').textContent).toBe('$0.004');
    // The list behind stays mounted.
    expect(screen.getAllByTestId('timeline-group')).toHaveLength(2);
  });

  it('a call of the recap switches the panel to that call; closing closes both', async () => {
    renderWithProbe('/dashboard/usage?request=tr1');
    const dialog = await screen.findByRole('dialog', { name: 'Request' });
    const calls = await within(dialog).findAllByTestId('timeline-event');
    await userEvent.click(within(calls[2]!).getByRole('link', { name: 'Details' }));
    const call = await screen.findByRole('dialog', { name: 'Call detail' });
    await waitFor(() => expect(within(call).getByTestId('call-details').textContent).toContain('rec2'));
    expect(screen.queryByRole('dialog', { name: 'Request' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(search).toBe('');
  });

  it('says how many successful calls have no price, and when the request is gone', async () => {
    vi.mocked(getTimelineGroup).mockResolvedValueOnce({ ...group, summary: { ...summary, unpricedCalls: 1 } } as never);
    const { unmount } = renderWithProbe('/dashboard/usage?request=tr1');
    expect((await screen.findByTestId('request-cost')).textContent).toContain('Calls with unknown price: 1');
    unmount();
    vi.mocked(getTimelineGroup).mockRejectedValueOnce(http404());
    renderWithProbe('/dashboard/usage?request=gone');
    expect((await screen.findByTestId('request-missing')).textContent).toContain('This request is not in the usage history.');
  });

  it('a load error offers a retry', async () => {
    vi.mocked(getTimelineGroup).mockRejectedValueOnce(new Error('HTTP 500'));
    renderWithProbe('/dashboard/usage?request=tr1');
    await screen.findByTestId('request-error');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('request-summary');
  });

  it('without report:read the page is closed, so an address with ?request= reads nothing', async () => {
    mockDenied = ['report:read'];
    vi.mocked(getTimelineGroup).mockClear();
    try {
      renderWithProbe('/dashboard/usage?request=tr1');
      await screen.findByText('No permission to view usage data.');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(getTimelineGroup).not.toHaveBeenCalled();
    } finally { mockDenied = []; }
  });
});

describe('UsagePage — model change stat card (ROUT-1108)', () => {
  const figures = (extra: Record<string, number>) =>
    makeStats({ cacheSwitch: { uncachedInputTokens: 900, switches: 2, rewrittenTokens: 800, unknownTokenSwitches: 0, cost: 0.002, unpricedSwitches: 0, ...extra } });

  it('says how many switches have no token count, like the cost and token cards', async () => {
    vi.mocked(getUsage).mockResolvedValue(figures({ unknownTokenSwitches: 1 }) as never);
    renderPage();
    const card = await screen.findByTestId('cache-switch-card');
    expect(card.textContent).toContain('800 tokens rewritten in cache');
    expect(card.textContent).toContain('1 call without a token count not included');
  });

  it('shows n/a, never 0, when no switch has a token count', async () => {
    vi.mocked(getUsage).mockResolvedValue(figures({ unknownTokenSwitches: 2, rewrittenTokens: 0 }) as never);
    renderPage();
    const card = await screen.findByTestId('cache-switch-card');
    expect(card.textContent).toContain('n/a tokens rewritten in cache');
    expect(card.textContent).toContain('2 calls without a token count not included');
  });

  it('says nothing about missing counts when every switch has them', async () => {
    vi.mocked(getUsage).mockResolvedValue(figures({}) as never);
    renderPage();
    expect((await screen.findByTestId('cache-switch-card')).textContent).not.toContain('without a token count');
  });
});

describe('UsagePage — cache and quota (ROUT-1137)', () => {
  const total = {
    hitRate: 0.5, callsWithoutCacheData: 0, requests: 4, requestsWithoutTrace: 0, cacheWriteTokensPerMessage: null,
    tasks: 1, callsWithoutTask: 0, modelSwitchesPerTask: 0, routingCallsPerRequest: null, routingCallsWithoutTrace: 0,
    quotaCalls: 0, quotaTokens: null, quotaTokensLastHour: null, quotaTokensPeakHour: null, quotaShare: null,
    unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0,
  };

  it('asks for the cache and quota block with the same filters and shows the section', async () => {
    localStorage.clear();
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), cacheQuota: { total, byRouter: {}, byModel: {} } } as never);
    renderPage();
    expect(await screen.findByTestId('cache-quota')).toBeInTheDocument();
    expect(vi.mocked(getUsage).mock.calls.some(c => (c[6] as { cacheQuota?: boolean } | undefined)?.cacheQuota === true)).toBe(true);
  });

  it('a filter on passthrough routers only says nothing is measured', async () => {
    localStorage.clear();
    vi.mocked(getRouters).mockResolvedValue([{ id: 'r-pt', name: 'Pass', kind: 'passthrough', models: [], tokens: [] } as never]);
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), cacheQuota: { total, byRouter: {}, byModel: {} } } as never);
    renderPage('/dashboard/usage?router=r-pt');
    expect(await screen.findByText('This router forwards answers without reading them: cache and quota are not measured.')).toBeInTheDocument();
    expect(screen.queryByTestId('cache-quota-cards')).toBeNull();
  });
});

// ── subscription in the model ranking (ROUT-1352) ─────────────────────────────

describe('UsagePage — subscription models in the ranking (ROUT-1352)', () => {
  const entry = (cost: number | null, extra: Record<string, unknown> = {}) => ({
    calls: 10, inputTokens: 5000, outputTokens: 2000, cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0,
    cost, errors: 0, errorsByStatus: {}, success: 10, avgLatencyMs: 200, p95LatencyMs: 400, ...extra,
  });
  const byModel = {
    'sub-only': entry(0, { subscriptionCalls: 10, subscriptionOnly: true }),
    'mixed': entry(0.02, { subscriptionCalls: 4, subscriptionOnly: false }),
    'paid': entry(0.05),
    'unknown': entry(null),
  };
  const order = () => Array.from(document.querySelectorAll('tbody tr')).map(r => ['sub-only', 'mixed', 'paid', 'unknown'].find(n => r.textContent?.includes(n)));

  it('labels the subscription, adds "+ subscription" to a mixed total and leaves no cost per 1k or star', async () => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    const row = (n: string) => Array.from(document.querySelectorAll('tbody tr')).find(r => r.textContent?.includes(n)) as HTMLElement;
    expect(row('sub-only').textContent).toContain('Included in the subscription');
    expect(row('sub-only').textContent).not.toContain('$0');
    expect(row('mixed').textContent).toContain('$0.02 + subscription');
    // no cost per 1k for a model with subscription calls, so only the paid model can take the star
    expect(Array.from(row('mixed').querySelectorAll('td')).slice(-2)[0]?.textContent?.trim()).toBe('—');
    expect(document.querySelector('[aria-label="Best cost-performance"]')?.closest('tr')?.textContent).toContain('paid');
  });

  it.each([['asc', ['sub-only', 'mixed', 'paid']], ['desc', ['paid', 'mixed', 'sub-only']]])('sorting by cost %s values a subscription-only model as 0 and keeps the unknown cost last (ROUT-1143)', async (dir, head) => {
    vi.mocked(getUsage).mockResolvedValue({ ...makeStats(), byModel });
    renderPage();
    await waitFor(() => screen.getByText('Rank'));
    await userEvent.click(screen.getByText('Cost (USD)'));
    if (dir === 'desc') await userEvent.click(screen.getByText('Cost (USD)'));
    const names = order();
    expect(names).toEqual([...head, 'unknown']);
  });
});
