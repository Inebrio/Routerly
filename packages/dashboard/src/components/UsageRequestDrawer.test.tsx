import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { UsageRequestDrawer } from './UsageRequestDrawer';

vi.mock('../api', () => ({ getTimelineGroup: vi.fn(), getTimeline: vi.fn(), streamTraces: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
import { getTimelineGroup } from '../api';

const events = [
  { id: 'e0', timestamp: '2024-06-02T10:00:00Z', kind: 'routing', outcome: 'success', durationMs: 50, cost: 0.0001, modelId: 'openai/gpt-4o-mini', recordId: 'rec0' },
  { id: 'e1', timestamp: '2024-06-02T10:00:01Z', kind: 'attempt', attempt: 1, outcome: 'error', durationMs: 300, cost: null, modelId: 'openai/gpt-4o', recordId: 'rec1', errorMessage: 'upstream 500' },
  { id: 'e2', timestamp: '2024-06-02T10:00:02Z', kind: 'attempt', attempt: 2, final: true, outcome: 'success', durationMs: 900, cost: 0.004, modelId: 'anthropic/claude', recordId: 'rec2' },
];
const summary = {
  calls: 3, succeeded: 2, failed: 1, blocked: 0, models: ['openai/gpt-4o-mini', 'openai/gpt-4o', 'anthropic/claude'],
  tokens: { calls: 3, inputTokens: 1500, cachedInputTokens: 400, cacheCreationInputTokens: 0, outputTokens: 600, unknownTokenCalls: 0 }, unpricedCalls: 0,
};
const group = (over: Record<string, unknown>) => ({
  id: 'tr1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:02Z', durationMs: 2050, routerId: 'r1', outcome: 'success',
  attempts: 2, fallback: true, correlated: true, cost: 0.0041, events, summary, ...over,
});

const renderDrawer = () => render(<MemoryRouter><UsageRequestDrawer id="tr1" onClose={() => {}} /></MemoryRouter>);
const costCard = () => screen.findByTestId('request-cost');

beforeEach(() => {
  vi.mocked(getTimelineGroup).mockReset();
});

describe('UsageRequestDrawer cost card (RLY-776)', () => {
  it('a request whose cost is unknown reads n/a, never a dash or $0', async () => {
    vi.mocked(getTimelineGroup).mockResolvedValue(group({ cost: null, unknownCostCalls: 2 }) as never);
    renderDrawer();
    await waitFor(() => expect(getTimelineGroup).toHaveBeenCalledWith('tr1'));
    expect((await costCard()).textContent).toContain('n/a');
    expect((await costCard()).textContent).not.toContain('$0');
  });

  it('a partial cost says how many calls are left out', async () => {
    vi.mocked(getTimelineGroup).mockResolvedValue(group({ cost: 0.004, unknownCostCalls: 1 }) as never);
    renderDrawer();
    expect((await costCard()).textContent).toContain('(+1 n/a)');
  });
});
