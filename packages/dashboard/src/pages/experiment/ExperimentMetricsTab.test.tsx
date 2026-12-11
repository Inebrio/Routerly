import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../../api', () => ({
  getExperimentMetrics: vi.fn(),
  getRouters: vi.fn(),
}));

vi.mock('./ExperimentLayout', () => ({ useExperiment: vi.fn() }));

import { ExperimentMetricsTab as Tab } from './ExperimentMetricsTab';
import { getExperimentMetrics, getRouters } from '../../api';
import { useExperiment } from './ExperimentLayout';

const mockGetMetrics = vi.mocked(getExperimentMetrics as (...a: unknown[]) => Promise<unknown>);
const mockGetRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockUseExperiment = vi.mocked(useExperiment);

const experiment = {
  id: 'exp-1', name: 'Cheap vs premium', rotation: 'sticky',
  variants: [{ id: 'v1', routerId: 'p1', name: 'Cheap' }, { id: 'v2', routerId: 'p2', name: 'Premium' }],
  tokens: [], createdAt: '2026-07-01T00:00:00.000Z',
};

const metrics = {
  experimentId: 'exp-1', minSamplesPerVariant: 30, totalCalls: 120, uncountedRecords: 7, ready: true,
  variants: [
    { variantId: 'v1', routerId: 'p1', name: 'Cheap', calls: 60, errors: 0, errorRate: 0, cost: 0.6, avgCostPerCall: 0.01, inputTokens: 100, outputTokens: 200, avgLatencyMs: 900, p95LatencyMs: 1400, judgedCalls: 10, avgScore: 6.4, enoughSamples: true },
    { variantId: 'v2', routerId: 'p2', name: 'Premium', calls: 60, errors: 3, errorRate: 0.05, cost: 3, avgCostPerCall: 0.05, inputTokens: 100, outputTokens: 220, avgLatencyMs: 1500, p95LatencyMs: 2600, judgedCalls: 10, avgScore: 8.2, enoughSamples: true },
  ],
};

const setExperiment = vi.fn();

/** The range picker is the shared one: its trigger is the only .btn-secondary here. */
const openPicker = () => userEvent.click(document.querySelector('button.btn-secondary') as HTMLElement);
// Local calendar days, like the picker: toISOString() is UTC and differs from the local day near midnight.
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => iso(new Date());

// The empty state links to the Token tab, so the tab needs a router around it.
const ExperimentMetricsTab = () => <MemoryRouter><Tab /></MemoryRouter>;

function setContext(experiment: unknown) {
  mockUseExperiment.mockReturnValue({ experiment, setExperiment } as unknown as ReturnType<typeof useExperiment>);
}

beforeEach(() => {
  mockGetMetrics.mockResolvedValue(metrics);
  mockGetRouters.mockResolvedValue([{ id: 'p1', name: 'Small model' }, { id: 'p2', name: 'Big model' }]);
  setContext(experiment);
});

afterEach(() => vi.clearAllMocks());

describe('ExperimentMetricsTab', () => {
  it('renders one row per variant with cost, latency and judge score', async () => {
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('120 calls measured')).toBeInTheDocument());
    const rows = [...document.querySelectorAll('tbody tr')];
    // Variant label first, then the router it routes to.
    await waitFor(() => expect(rows.map(r => r.querySelector('td')!.textContent))
      .toEqual(['CheapSmall model', 'PremiumBig model']));
    // Both variants took half the traffic.
    expect(screen.getAllByText('50.0%')).toHaveLength(2);
    expect(screen.getByText('$0.60')).toBeInTheDocument();
    expect(screen.getByText('3 (5.0%)')).toBeInTheDocument();
    expect(screen.getByText('900 ms')).toBeInTheDocument();
    expect(screen.getByText('2600 ms')).toBeInTheDocument();
    expect(screen.getByText('6.4 / 10')).toBeInTheDocument();
    expect(screen.getByText('8.2 / 10')).toBeInTheDocument();
  });

  it('measures the whole history by default and narrows to the chosen window', async () => {
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(mockGetMetrics).toHaveBeenCalledWith('exp-1', {}));
    await openPicker();
    await userEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    const d = new Date(); d.setDate(d.getDate() - 6);
    const from = iso(d);
    await waitFor(() => expect(mockGetMetrics).toHaveBeenLastCalledWith('exp-1', { from, to: today() }));
  });

  it('carries the comparison in the table alone, no summary widgets', async () => {
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('120 calls measured')).toBeInTheDocument());
    expect(document.querySelector('.stats-grid')).toBeNull();
    expect(screen.queryByText('Cheapest per call')).toBeNull();
    expect(screen.queryByText('Best judge score')).toBeNull();
  });

  it('shows each row distance from the best arm', async () => {
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('120 calls measured')).toBeInTheDocument());
    // Premium costs 5x the cheap arm and is 67% slower; the best arm carries no gap.
    expect(screen.getByText('+400%')).toBeInTheDocument();
    expect(screen.getByText('+67%')).toBeInTheDocument();
    expect(screen.getByText('-22%')).toBeInTheDocument();
  });

  it('shows tokens and time to first token per variant', async () => {
    mockGetMetrics.mockResolvedValue({
      ...metrics,
      variants: [{ ...metrics.variants[0]!, avgTtftMs: 240 }, metrics.variants[1]!],
    });
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('100 / 200')).toBeInTheDocument());
    expect(screen.getByText('240 ms')).toBeInTheDocument();
  });

  it('adds the first answer token only when it differs from the first token (ROUT-1331)', async () => {
    mockGetMetrics.mockResolvedValue({
      ...metrics,
      variants: [{ ...metrics.variants[0]!, avgTtftMs: 240, avgAnswerTtftMs: 900 }, { ...metrics.variants[1]!, avgTtftMs: 300, avgAnswerTtftMs: 300 }],
    });
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('answer 900 ms')).toBeInTheDocument());
    expect(screen.queryByText('answer 300 ms')).toBeNull();
  });

  it('flags a comparison that has too few calls', async () => {
    mockGetMetrics.mockResolvedValue({
      ...metrics, ready: false,
      variants: [{ ...metrics.variants[0]!, calls: 4, enoughSamples: false }, metrics.variants[1]!],
    });
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText(/Not conclusive yet/)).toBeInTheDocument());
    expect(screen.getByText('Low sample')).toBeInTheDocument();
  });

  it('shows an empty state before any call lands', async () => {
    mockGetMetrics.mockResolvedValue({ ...metrics, totalCalls: 0, variants: [] });
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText(/No calls in this window yet/)).toBeInTheDocument());
  });

  describe('window without measured calls (ROUT-1226)', () => {
    const zero = (v: typeof metrics.variants[number]) => ({
      ...v, calls: 0, errors: 0, errorRate: 0, cost: 0, avgCostPerCall: 0, inputTokens: 0, outputTokens: 0,
      avgLatencyMs: undefined, p95LatencyMs: undefined, judgedCalls: 0, avgScore: undefined, enoughSamples: false,
    });
    const empty = { ...metrics, totalCalls: 0, uncountedRecords: 0, ready: false, variants: metrics.variants.map(zero) };
    const rule = 'Only completion calls made with the experiment token are counted; calls made with a router token, even one of its variants, are not.';

    it('explains the counting rule instead of a table of zeros, with the Token tab as next step', async () => {
      mockGetMetrics.mockResolvedValue(empty);
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByTestId('empty-state')).toBeInTheDocument());
      expect(screen.getByRole('heading', { name: 'No completion calls measured in this window' })).toBeInTheDocument();
      expect(screen.getByText(rule)).toBeInTheDocument();
      expect(document.querySelector('table')).toBeNull();
      expect(document.querySelector('.empty-state-note')).toBeNull();
      // The whole history is already shown: nothing wider to look at, so the step is the token.
      expect(screen.queryByRole('button', { name: 'Show all time' })).toBeNull();
      expect(screen.getByRole('link', { name: 'Open the experiment token' })).toHaveAttribute('href', '/dashboard/routers/experiments/exp-1/token');
    });

    it('counts the records the comparison leaves out, as the API reports them', async () => {
      mockGetMetrics.mockResolvedValue({ ...empty, uncountedRecords: 3 });
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByText(/^3 records of this experiment were not counted/)).toBeInTheDocument());
      expect(screen.getByText(/^3 records/)).toHaveClass('empty-state-note');
      expect(screen.getByText(/^3 records/).textContent).toContain('embeddings, audio, images, rerank');
    });

    it('uses the singular for one uncounted record', async () => {
      mockGetMetrics.mockResolvedValue({ ...empty, uncountedRecords: 1 });
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByText(/^1 record of this experiment was not counted/)).toBeInTheDocument());
    });

    it('offers the whole history when the window is narrowed, and reloads with it', async () => {
      mockGetMetrics.mockResolvedValue(empty);
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByTestId('empty-state')).toBeInTheDocument());
      await openPicker();
      await userEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
      await waitFor(() => expect(mockGetMetrics).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole('link', { name: 'Open the experiment token' })).toBeNull();
      await userEvent.click(await screen.findByRole('button', { name: 'Show all time' }));
      await waitFor(() => expect(mockGetMetrics).toHaveBeenLastCalledWith('exp-1', {}));
    });

    it('keeps the counting rule above a populated table, without the uncounted note', async () => {
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByText('120 calls measured')).toBeInTheDocument());
      expect(document.querySelector('.section-desc')!.textContent).toContain(rule);
      // uncountedRecords is 7 here: the note belongs to the empty window only.
      expect(screen.queryByText(/records of this experiment were not counted/)).toBeNull();
    });

    it('shows dashes, not zeros, for a variant without calls; calls and errors stay 0', async () => {
      // Same response the API and the CLI read: one arm took every call in the window.
      mockGetMetrics.mockResolvedValue({ ...metrics, totalCalls: 60, variants: [metrics.variants[0]!, zero(metrics.variants[1]!)] });
      render(<ExperimentMetricsTab />);
      await waitFor(() => expect(screen.getByText('60 calls measured')).toBeInTheDocument());
      const cells = [...document.querySelectorAll('tbody tr')[1]!.querySelectorAll('td')].map(c => c.textContent);
      // Variant, calls, share, errors, tokens, cost, cost/call, avg latency, p95, TTFT, judge score.
      expect(cells.slice(1)).toEqual(['0', '0.0%', '0', '—', '—', '—', '—', '—', '—', '—']);
      // The measured arm keeps its numbers and no gap is computed against an empty one.
      const first = [...document.querySelectorAll('tbody tr')[0]!.querySelectorAll('td')].map(c => c.textContent);
      expect(first.slice(1, 7)).toEqual(['60', '100.0%', '0', '100 / 200', '$0.60', '$0.01']);
      expect(screen.queryByText('-100%')).toBeNull();
    });
  });

  it('leaves the judge score blank when nothing was judged', async () => {
    mockGetMetrics.mockResolvedValue({
      ...metrics,
      variants: metrics.variants.map(v => ({ ...v, judgedCalls: 0, avgScore: undefined })),
    });
    render(<ExperimentMetricsTab />);
    // Judge score is the last cell of each row; TTFT is blank here too.
    await waitFor(() => expect([...document.querySelectorAll('tbody tr')]
      .map(r => r.querySelector('td:last-child')!.textContent)).toEqual(['—', '—']));
  });

  it('reports a failed metrics load', async () => {
    mockGetMetrics.mockRejectedValue(new Error('offline'));
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('offline')).toBeInTheDocument());
  });

  it('renders nothing until the layout has the experiment', () => {
    setContext(null);
    const { container } = render(<Tab />);
    expect(container).toBeEmptyDOMElement();
    expect(mockGetMetrics).not.toHaveBeenCalled();
  });
});

describe('ExperimentMetricsTab — subscription (ROUT-1352)', () => {
  it('a variant with subscription calls shows the label or "+ subscription", no average and is never the cheapest', async () => {
    mockGetMetrics.mockResolvedValue({
      ...metrics,
      variants: [
        { ...metrics.variants[0]!, cost: 0, subscriptionCalls: 60, subscriptionOnly: true },
        { ...metrics.variants[1]!, subscriptionCalls: 0, subscriptionOnly: false },
      ],
    });
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(screen.getByText('120 calls measured')).toBeInTheDocument());
    const rows = [...document.querySelectorAll('tbody tr')];
    expect(rows[0]!.textContent).toContain('Included in the subscription');
    expect(rows[0]!.textContent).not.toContain('$0');
    // Only one variant is comparable on cost: no winner, no cost gap
    expect(rows[1]!.textContent).not.toContain('+400%');
    mockGetMetrics.mockResolvedValue({
      ...metrics,
      variants: [{ ...metrics.variants[0]!, subscriptionCalls: 20, subscriptionOnly: false }, { ...metrics.variants[1]!, subscriptionCalls: 0, subscriptionOnly: false }],
    });
    document.body.innerHTML = '';
    render(<ExperimentMetricsTab />);
    await waitFor(() => expect(document.querySelectorAll('tbody tr').length).toBe(2));
    expect(document.querySelectorAll('tbody tr')[0]!.textContent).toContain('$0.60 + subscription');
  });
});
