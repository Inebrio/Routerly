import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../usage/usageStore.js', () => ({
  readUsageRecords: vi.fn(),
}));

import { scoreOrchestratorCandidates } from './orchestrate.js';
import { readUsageRecords } from '../usage/usageStore.js';
import type { OrchestratorCandidateRef, RouterConfig, UsageRecord } from '@routerly/shared';

const mockReadUsageRecords = vi.mocked(readUsageRecords);

afterEach(() => { vi.clearAllMocks(); });

function router(id: string, kind?: RouterConfig['kind']): RouterConfig {
  return { id, name: id, tokens: [], members: [], models: [], ...(kind !== undefined ? { kind } : {}) };
}

function candidate(routerId: string): OrchestratorCandidateRef {
  return { routerId };
}

// Fills in the required UsageRecord fields the scoring math never reads, so each
// test only spells out the fields its own signal (health/rate-limit/fairness/
// performance/budget-remaining) actually cares about.
function usage(overrides: Partial<UsageRecord> & Pick<UsageRecord, 'orchestratorId' | 'routerId' | 'outcome' | 'timestamp'>): UsageRecord {
  return {
    id: `u-${Math.random()}`,
    modelId: 'm1',
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
    latencyMs: 0,
    ...overrides,
  };
}

describe('scoreOrchestratorCandidates', () => {
  it('never throws on an empty candidate pool', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    await expect(scoreOrchestratorCandidates('orc-1', [], [])).resolves.toEqual([]);
  });

  it('bypasses scoring for a single candidate (no usage read needed)', async () => {
    const candidates = [candidate('r1')];
    const result = await scoreOrchestratorCandidates('orc-1', candidates, [router('r1')]);
    expect(result).toEqual(candidates);
    expect(mockReadUsageRecords).not.toHaveBeenCalled();
  });

  it('AC3: with no usage history every candidate ties on quality, so array position (priority) decides the order', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('r2'), candidate('r3'), candidate('r1')];
    const liveRouters = [router('r1'), router('r2'), router('r3')];
    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(result.map(c => c.routerId)).toEqual(['r2', 'r3', 'r1']);
  });

  it('produces the same deterministic order on repeated calls', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('r3'), candidate('r1'), candidate('r2')];
    const liveRouters = [router('r1'), router('r2'), router('r3')];
    const first = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    const second = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(first.map(c => c.routerId)).toEqual(second.map(c => c.routerId));
    // every candidate ties on quality -> input array order is the final tiebreak
    expect(first.map(c => c.routerId)).toEqual(['r3', 'r1', 'r2']);
  });

  it('never wrongly excludes a valid router-kind candidate', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('r1'), candidate('r2')];
    const liveRouters = [router('r1'), router('r2')];
    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(result).toHaveLength(2);
    expect(result.map(c => c.routerId).sort()).toEqual(['r1', 'r2']);
  });

  it('silently excludes a candidate whose router id no longer exists (EC3, deleted router)', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('r1'), candidate('deleted-router')];
    const liveRouters = [router('r1')];
    const resolved = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(resolved.map(c => c.routerId)).toEqual(['r1']);
  });

  it('silently excludes a candidate whose router id was repointed to another kind', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('r1'), candidate('orc-2')];
    const liveRouters = [router('r1'), router('orc-2', 'orchestrator')];
    const resolved = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(resolved.map(c => c.routerId)).toEqual(['r1']);
  });

  it('returns an empty array, not a throw, when every candidate has been deleted', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates = [candidate('gone-1'), candidate('gone-2')];
    await expect(scoreOrchestratorCandidates('orc-1', candidates, [])).resolves.toEqual([]);
  });

  it("reads the Orchestrator's own policies array, same as a plain Router's health/rate-limit/fairness policies", async () => {
    const now = Date.now();
    // r1 has recent errors that would tank its health score under default config.
    mockReadUsageRecords.mockResolvedValue([
      usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'error', timestamp: new Date(now - 1000).toISOString() }),
      usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'error', timestamp: new Date(now - 2000).toISOString() }),
    ]);
    const candidates = [candidate('r1'), candidate('r2')];
    const liveRouters = [router('r1'), router('r2')];

    // Default (no policies configured): r1's error history should demote it below r2 despite being first in the array.
    const withDefaultHealth = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters);
    expect(withDefaultHealth.map(c => c.routerId)).toEqual(['r2', 'r1']);

    // health/rate-limit/fairness explicitly disabled on the Orchestrator: every candidate ties on
    // quality (1.0) -> falls back to array position, so r1 (listed first) wins (AC3).
    const allDisabled = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, [
      { type: 'health', enabled: false },
      { type: 'rate-limit', enabled: false },
      { type: 'fairness', enabled: false },
    ]);
    expect(allDisabled.map(c => c.routerId)).toEqual(['r1', 'r2']);
  });

  // Isolates health/rate-limit/fairness so only the signal under test drives the order.
  const onlyPerformance = [
    { type: 'health' as const, enabled: false },
    { type: 'rate-limit' as const, enabled: false },
    { type: 'fairness' as const, enabled: false },
  ];
  const onlyBudgetRemaining = [
    { type: 'health' as const, enabled: false },
    { type: 'rate-limit' as const, enabled: false },
    { type: 'fairness' as const, enabled: false },
    { type: 'performance' as const, enabled: false },
  ];

  it('AC4: ranks the candidate with lower Orchestrator-scoped average latency higher via performance', async () => {
    const now = Date.now();
    mockReadUsageRecords.mockResolvedValue([
      // r1: fast (10ms). r2: slow (1000ms). Both success, both recent.
      usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'success', latencyMs: 10, timestamp: new Date(now - 1000).toISOString() }),
      usage({ orchestratorId: 'orc-1', routerId: 'r2', outcome: 'success', latencyMs: 1000, timestamp: new Date(now - 1000).toISOString() }),
    ]);
    const candidates = [candidate('r1'), candidate('r2')];
    const liveRouters = [router('r1'), router('r2')];

    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, onlyPerformance);
    expect(result.map(c => c.routerId)).toEqual(['r1', 'r2']);
  });

  it('AC5: ranks the candidate with more remaining headroom under its own configured limits higher via budget-remaining', async () => {
    const now = new Date().toISOString();
    // r1: 9/10 calls used this period (little headroom). r2: 1/10 used (lots of headroom).
    mockReadUsageRecords.mockResolvedValue([
      ...Array.from({ length: 9 }, () => usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'success', timestamp: now })),
      usage({ orchestratorId: 'orc-1', routerId: 'r2', outcome: 'success', timestamp: now }),
    ]);
    const limits = [{ metric: 'calls' as const, windowType: 'period' as const, period: 'daily' as const, value: 10 }];
    const candidates: OrchestratorCandidateRef[] = [
      { routerId: 'r1', limits },
      { routerId: 'r2', limits },
    ];
    const liveRouters = [router('r1'), router('r2')];

    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, onlyBudgetRemaining);
    expect(result.map(c => c.routerId)).toEqual(['r2', 'r1']);
  });

  it('AC6: a candidate with zero limits configured is neutral (1.0), not excluded or penalized versus a candidate with full headroom', async () => {
    mockReadUsageRecords.mockResolvedValue([]); // no usage history at all (EC1)
    const candidates: OrchestratorCandidateRef[] = [
      { routerId: 'r1' }, // no `limits` at all
      { routerId: 'r2', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 10 }] }, // configured but unused -> full headroom
    ];
    const liveRouters = [router('r1'), router('r2')];

    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, onlyBudgetRemaining);
    // Both score a neutral 1.0 on budget-remaining -> tie -> earlier position in the input array
    // wins, proving neither was excluded nor penalized for having no `limits` at all.
    expect(result.map(c => c.routerId)).toEqual(['r1', 'r2']);
  });

  it('EC1: zero usage history against a candidate leaves performance/budget-remaining neutral, no throw', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const candidates: OrchestratorCandidateRef[] = [
      { routerId: 'r1', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 10 }] },
      { routerId: 'r2' },
    ];
    const liveRouters = [router('r1'), router('r2')];

    const result = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, [
      { type: 'health', enabled: false }, { type: 'rate-limit', enabled: false }, { type: 'fairness', enabled: false },
      { type: 'performance', enabled: true }, { type: 'budget-remaining', enabled: true },
    ]);
    // No history anywhere -> both signals neutral for both candidates -> tie -> position decides.
    expect(result.map(c => c.routerId)).toEqual(['r1', 'r2']);
  });

  it('EC2: a candidate whose target Router was deleted is excluded before performance/budget-remaining are ever computed, no crash', async () => {
    mockReadUsageRecords.mockResolvedValue([
      usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'success', latencyMs: 10, timestamp: new Date().toISOString() }),
    ]);
    const candidates: OrchestratorCandidateRef[] = [
      { routerId: 'r1', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 10 }] },
      { routerId: 'deleted-router', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] },
    ];
    const liveRouters = [router('r1')]; // 'deleted-router' no longer resolves

    const resolved = await scoreOrchestratorCandidates('orc-1', candidates, liveRouters, [
      { type: 'performance', enabled: true }, { type: 'budget-remaining', enabled: true },
    ]);
    expect(resolved.map(c => c.routerId)).toEqual(['r1']);
  });

  it('ROUT-298: onRanked receives the ranked entries (candidate, 0..1 quality, index) in final order', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    const onRanked = vi.fn();
    const candidates = [candidate('r2'), candidate('r1')];
    const result = await scoreOrchestratorCandidates('orc-1', candidates, [router('r1'), router('r2')], undefined, 'default', onRanked);
    expect(onRanked).toHaveBeenCalledTimes(1);
    const ranked = onRanked.mock.calls[0]![0] as { candidate: OrchestratorCandidateRef; quality: number }[];
    expect(ranked.map(r => r.candidate.routerId)).toEqual(result.map(c => c.routerId));
    expect(ranked.every(r => r.quality >= 0 && r.quality <= 1)).toBe(true);
  });

  it('ROUT-298: the single-candidate bypass runs no ranking, so onRanked is not called', async () => {
    const onRanked = vi.fn();
    await scoreOrchestratorCandidates('orc-1', [candidate('r1')], [router('r1')], undefined, 'default', onRanked);
    expect(onRanked).not.toHaveBeenCalled();
  });
});

describe("scoreOrchestratorCandidates — 'decision-model' (ROUT-299)", () => {
  const live = [router('r1'), router('r2'), router('r3')];
  const cands = [candidate('r1'), candidate('r2'), candidate('r3')];
  const model = { id: 'jev', name: 'jev', provider: 'typesafe', endpoint: 'https://x', cost: { inputPerMillion: 0, outputPerMillion: 0 }, capabilities: { decision: true } } as never;
  const env = (decide: unknown) => ({
    config: { model: 'jev' },
    env: { request: { model: 'x', messages: [{ role: 'user', content: 'ciao' }] } as never, router: router('orc-1', 'orchestrator'), deps: { decide: decide as never, models: async () => [model], track: vi.fn(async () => {}) as never } },
  });
  // Pair answers: the candidate with the higher strength wins its pair.
  const answer = (strength: number[]) => {
    const answers: Record<string, unknown> = {};
    for (let i = 0; i < strength.length; i++) for (let j = i + 1; j < strength.length; j++) {
      const w = strength[i]! >= strength[j]! ? `c${i}` : `c${j}`;
      answers[`p${i}_${j}`] = { type: 'choice', choice: w, confidence: 0.9, probabilities: {} };
    }
    return { ok: true, result: { model: 'jev', inputTokens: 1, outputTokens: 1, latencyMs: 1, answers } };
  };

  // r1 failing, r2 and r3 healthy: the health signal tells the candidates apart.
  const history = () => {
    const now = Date.now();
    return [
      usage({ orchestratorId: 'orc-1', routerId: 'r1', outcome: 'error', timestamp: new Date(now - 1000).toISOString() }),
      usage({ orchestratorId: 'orc-1', routerId: 'r2', outcome: 'success', latencyMs: 10, timestamp: new Date(now - 1000).toISOString() }),
      usage({ orchestratorId: 'orc-1', routerId: 'r3', outcome: 'success', latencyMs: 10, timestamp: new Date(now - 1000).toISOString() }),
    ];
  };

  it('orders the candidate routers by the decision scores and reports the decision', async () => {
    mockReadUsageRecords.mockResolvedValue(history());
    let trace: unknown;
    const result = await scoreOrchestratorCandidates('orc-1', cands, live, undefined, 'decision-model', (_r, d) => { trace = d; }, env(vi.fn(async () => answer([0, 4, 2]))));
    expect(result.map(c => c.routerId)).toEqual(['r2', 'r3', 'r1']);
    expect(trace).toMatchObject({ model: 'jev', defaultApplied: false });
  });

  it('decision model down: default order (priority), served, trace says why', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    let trace: unknown;
    const decide = vi.fn(async () => ({ ok: false, error: 'down', latencyMs: 1, timedOut: false }));
    mockReadUsageRecords.mockResolvedValue(history());
    const result = await scoreOrchestratorCandidates('orc-1', cands, live, undefined, 'decision-model', (_r, d) => { trace = d; }, env(decide));
    expect(result.map(c => c.routerId)).toEqual(['r2', 'r3', 'r1']); // default: r1 has the worst health
    expect(trace).toMatchObject({ defaultApplied: true, reason: 'unavailable', code: 'upstream_error', message: 'down' });
  });

  it('no history: every signal is equal, the decision model is not asked, priority order', async () => {
    mockReadUsageRecords.mockResolvedValue([]);
    let trace: unknown;
    const decide = vi.fn();
    const result = await scoreOrchestratorCandidates('orc-1', cands, live, undefined, 'decision-model', (_r, d) => { trace = d; }, env(decide));
    expect(result.map(c => c.routerId)).toEqual(['r1', 'r2', 'r3']);
    expect(trace).toMatchObject({ defaultApplied: true, reason: 'skipped', code: 'no_signal', message: /nothing to arbitrate/ });
    expect(decide).not.toHaveBeenCalled();
  });
});
