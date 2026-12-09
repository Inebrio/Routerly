import { describe, it, expect } from 'vitest';
import type { ExperimentConfig, RouterConfig, UsageRecord } from '@routerly/shared';
import { computeExperimentMetrics, filterByWindow, InvalidWindowError } from './metrics.js';

/** `undefined` is allowed per field so a test can drop one from the fixture. */
function experiment(over: { [K in keyof ExperimentConfig]?: ExperimentConfig[K] | undefined } = {}): ExperimentConfig {
  return {
    id: 'exp-1',
    name: 'Prompt A vs B',
    rotation: 'round-robin',
    variants: [
      { id: 'v-a', routerId: 'proj-a' },
      { id: 'v-b', routerId: 'proj-b', name: 'Cheap arm' },
    ],
    tokens: [],
    createdAt: '2026-08-01T00:00:00.000Z',
    ...over,
  } as ExperimentConfig;
}

let seq = 0;
function record(over: { [K in keyof UsageRecord]?: UsageRecord[K] | undefined } = {}): UsageRecord {
  seq += 1;
  return {
    id: `u-${seq}`,
    timestamp: '2026-08-01T10:00:00.000Z',
    routerId: 'proj-a',
    modelId: 'm1',
    inputTokens: 100,
    outputTokens: 50,
    cost: 0.01,
    latencyMs: 200,
    outcome: 'success',
    experimentId: 'exp-1',
    experimentVariantId: 'v-a',
    ...over,
  } as UsageRecord;
}

describe('computeExperimentMetrics', () => {
  it('returns a zeroed row for a variant that never ran', () => {
    const m = computeExperimentMetrics(experiment(), []);
    expect(m.totalCalls).toBe(0);
    expect(m.variants).toHaveLength(2);
    expect(m.variants[0]).toMatchObject({
      variantId: 'v-a', calls: 0, errors: 0, errorRate: 0, cost: 0,
      avgCostPerCall: 0, avgLatencyMs: 0, p95LatencyMs: 0, judgedCalls: 0, enoughSamples: false,
    });
    expect(m.variants[0]).not.toHaveProperty('avgScore');
    expect(m.variants[0]).not.toHaveProperty('avgTtftMs');
    expect(m.ready).toBe(false);
  });

  it('counts only the records this experiment routed', () => {
    const m = computeExperimentMetrics(experiment(), [
      record(),
      record({ experimentId: 'exp-other', experimentVariantId: 'v-a' }),
      record({ experimentId: undefined, experimentVariantId: undefined }),
    ]);
    expect(m.totalCalls).toBe(1);
    expect(m.variants[0]!.calls).toBe(1);
  });

  it('splits the records per variant', () => {
    const m = computeExperimentMetrics(experiment(), [
      record(),
      record(),
      record({ experimentVariantId: 'v-b', routerId: 'proj-b', cost: 0.002 }),
    ]);
    expect(m.variants[0]!.calls).toBe(2);
    expect(m.variants[1]!.calls).toBe(1);
    expect(m.variants[0]!.cost).toBeCloseTo(0.02, 6);
    expect(m.variants[1]!.cost).toBeCloseTo(0.002, 6);
    expect(m.variants[0]!.avgCostPerCall).toBeCloseTo(0.01, 6);
  });

  it('excludes the gateway overhead calls from the comparison', () => {
    const m = computeExperimentMetrics(experiment(), [
      record(),
      record({ callType: 'routing', cost: 1 }),
      record({ callType: 'guardrail', cost: 1 }),
      record({ callType: 'judge', cost: 1 }),
    ]);
    expect(m.variants[0]!.calls).toBe(1);
    expect(m.variants[0]!.cost).toBeCloseTo(0.01, 6);
  });

  it('keeps records that predate callType', () => {
    const m = computeExperimentMetrics(experiment(), [record({ callType: undefined })]);
    expect(m.variants[0]!.calls).toBe(1);
  });

  it('counts errors but not guardrail blocks', () => {
    const m = computeExperimentMetrics(experiment(), [
      record(),
      record({ outcome: 'error' }),
      record({ outcome: 'timeout' }),
      record({ outcome: 'blocked' }),
    ]);
    expect(m.variants[0]!.calls).toBe(4);
    expect(m.variants[0]!.errors).toBe(2);
    expect(m.variants[0]!.errorRate).toBeCloseTo(0.5, 6);
  });

  it('sums the tokens and averages the latency', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ latencyMs: 100 }),
      record({ latencyMs: 300, inputTokens: 200, outputTokens: 10 }),
    ]);
    expect(m.variants[0]!.inputTokens).toBe(300);
    expect(m.variants[0]!.outputTokens).toBe(60);
    expect(m.variants[0]!.avgLatencyMs).toBe(200);
  });

  it('reports p95 latency off the slow tail', () => {
    const records = Array.from({ length: 20 }, (_, i) => record({ latencyMs: (i + 1) * 100 }));
    const m = computeExperimentMetrics(experiment(), records);
    expect(m.variants[0]!.p95LatencyMs).toBe(1900);
  });

  it('averages ttft over the streamed calls only', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ ttftMs: 100 }),
      record({ ttftMs: 300, latencyMs: 1000 }), // a ttft is always below the latency of its call
      record(),
    ]);
    expect(m.variants[0]!.avgTtftMs).toBe(200);
  });

  it('averages the answer ttft over the records that measured it only (ROUT-1330)', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ ttftMs: 100, answerTtftMs: 1000, latencyMs: 5000 }),
      record({ ttftMs: 100, answerTtftMs: 3000, latencyMs: 5000 }),
      record({ ttftMs: 100, latencyMs: 5000 }),
    ]);
    expect(m.variants[0]!.avgAnswerTtftMs).toBe(2000);
    expect(computeExperimentMetrics(experiment(), [record({ ttftMs: 100 })]).variants[0]).not.toHaveProperty('avgAnswerTtftMs');
  });

  it('ignores the ttft an old non-streamed record stored as its whole latency (ROUT-1297)', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ ttftMs: 100, latencyMs: 1000 }),
      record({ ttftMs: 2028, latencyMs: 2028 }),
    ]);
    expect(m.variants[0]!.avgTtftMs).toBe(100);
  });

  it('turns the judge tally into an average', () => {
    const m = computeExperimentMetrics(
      experiment({ judgeScores: { 'v-a': { count: 4, totalScore: 30, lastAt: '2026-08-01T11:00:00.000Z' } } }),
      [record()],
    );
    expect(m.variants[0]!.judgedCalls).toBe(4);
    expect(m.variants[0]!.avgScore).toBeCloseTo(7.5, 6);
    expect(m.variants[1]!.judgedCalls).toBe(0);
    expect(m.variants[1]).not.toHaveProperty('avgScore');
  });

  it('ignores an empty tally rather than dividing by zero', () => {
    const m = computeExperimentMetrics(
      experiment({ judgeScores: { 'v-a': { count: 0, totalScore: 0, lastAt: '2026-08-01T11:00:00.000Z' } } }),
      [record()],
    );
    expect(m.variants[0]).not.toHaveProperty('avgScore');
  });

  it('names the variant, falling back to its router name', () => {
    const routers: RouterConfig[] = [
      { id: 'proj-a', name: 'Baseline', tokens: [], members: [], models: [] },
      { id: 'proj-b', name: 'Challenger', tokens: [], members: [], models: [] },
    ];
    const m = computeExperimentMetrics(experiment(), [], routers);
    expect(m.variants[0]!.name).toBe('Baseline');
    expect(m.variants[1]!.name).toBe('Cheap arm');
  });

  it('leaves the name off when neither the variant nor a router supplies one', () => {
    const m = computeExperimentMetrics(experiment({ variants: [{ id: 'v-a', routerId: 'gone' }] }), []);
    expect(m.variants[0]).not.toHaveProperty('name');
  });

  it('is ready only when every variant reached the sample floor', () => {
    const exp = experiment({ minSamplesPerVariant: 2 });
    const partial = computeExperimentMetrics(exp, [record(), record()]);
    expect(partial.variants[0]!.enoughSamples).toBe(true);
    expect(partial.variants[1]!.enoughSamples).toBe(false);
    expect(partial.ready).toBe(false);

    const full = computeExperimentMetrics(exp, [
      record(), record(),
      record({ experimentVariantId: 'v-b' }), record({ experimentVariantId: 'v-b' }),
    ]);
    expect(full.ready).toBe(true);
  });

  it('defaults the sample floor to the shared constant', () => {
    expect(computeExperimentMetrics(experiment(), []).minSamplesPerVariant).toBe(30);
  });

  it('is never ready without variants', () => {
    const m = computeExperimentMetrics(experiment({ variants: [] }), []);
    expect(m.variants).toEqual([]);
    expect(m.ready).toBe(false);
  });

  it('echoes the experiment id', () => {
    const m = computeExperimentMetrics(experiment(), []);
    expect(m.experimentId).toBe('exp-1');
  });
});

describe('computeExperimentMetrics — requestType and uncountedRecords', () => {
  const expToken = { id: 'tok-1', token: 'sk-rt-x', tokenSnippet: 'sk-rt-x', createdAt: '2026-08-01T00:00:00.000Z' };

  it('counts only chat/completion calls and reports the rest as uncounted', () => {
    // 3 successful chats + 1 failed chat count; 2 embeddings + 5 routing do not,
    // but they belong to the experiment, so they land in uncountedRecords.
    const records = [
      record({ requestType: 'chat' }),
      record({ requestType: 'chat' }),
      record({ requestType: 'chat' }),
      record({ requestType: 'chat', outcome: 'error' }),
      record({ requestType: 'embedding', callType: 'completion' }),
      record({ requestType: 'embedding', callType: 'completion' }),
      ...Array.from({ length: 5 }, () => record({ callType: 'routing' })),
    ];
    const m = computeExperimentMetrics(experiment(), records);
    expect(m.totalCalls).toBe(4);
    expect(m.variants[0]!.calls).toBe(4);
    expect(m.variants[0]!.errors).toBe(1);
    expect(m.uncountedRecords).toBe(7);
  });

  it('reports zero uncounted records for an experiment that never ran', () => {
    const m = computeExperimentMetrics(experiment(), []);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(0);
  });

  it('counts an embeddings-only experiment as all uncounted', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ requestType: 'embedding', callType: 'completion' }),
      record({ requestType: 'embedding', callType: 'completion' }),
      record({ requestType: 'embedding', callType: 'completion' }),
    ]);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(3);
  });

  it('counts a completion call made with the experiment token but no experimentId as uncounted only', () => {
    const exp = experiment({ tokens: [expToken] });
    const m = computeExperimentMetrics(exp, [
      record({ experimentId: undefined, experimentVariantId: undefined, tokenId: 'tok-1', requestType: 'chat' }),
    ]);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(1);
    expect(m.variants.every(v => v.calls === 0)).toBe(true);
  });

  it('counts legacy records without requestType, and requestType completion', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ callType: 'completion', requestType: undefined }),
      record({ callType: 'completion', requestType: 'completion' }),
    ]);
    expect(m.totalCalls).toBe(2);
    expect(m.uncountedRecords).toBe(0);
  });

  it('leaves rerank, image and audio calls out of totalCalls but counts them as uncounted', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ requestType: 'rerank', callType: 'completion' }),
      record({ requestType: 'image', callType: 'completion' }),
      record({ requestType: 'audio', callType: 'completion' }),
    ]);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(3);
  });

  it('keeps counting a record whose variant was removed, without a variant row', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ experimentVariantId: 'v-gone' }),
    ]);
    expect(m.totalCalls).toBe(1);
    expect(m.variants.every(v => v.calls === 0)).toBe(true);
    expect(m.uncountedRecords).toBe(0);
  });

  it('does not count records of another experiment or of a plain router token', () => {
    const exp = experiment({ tokens: [expToken] });
    const m = computeExperimentMetrics(exp, [
      record({ experimentId: 'exp-other', experimentVariantId: 'v-a' }),
      record({ experimentId: undefined, experimentVariantId: undefined, tokenId: 'tok-router' }),
    ]);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(0);
  });

  it('counts attributed overhead callTypes as uncounted too', () => {
    const m = computeExperimentMetrics(experiment(), [
      record({ callType: 'guardrail', requestType: 'chat' }),
      record({ callType: 'judge', requestType: 'chat' }),
    ]);
    expect(m.totalCalls).toBe(0);
    expect(m.uncountedRecords).toBe(2);
  });
});

describe('filterByWindow', () => {
  const rec = (timestamp: string) => record({ timestamp });
  /** Local-time timestamp, so a date-only bound covers it in any timezone. */
  const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0) =>
    new Date(y, mo - 1, d, h, mi, s, 0).toISOString();

  it('returns everything when no bound is given', () => {
    const records = [rec('2026-08-01T10:00:00.000Z'), rec('2020-01-01T00:00:00.000Z')];
    expect(filterByWindow(records, '', '')).toHaveLength(2);
    expect(filterByWindow(records, undefined, undefined)).toHaveLength(2);
  });

  it('cuts at the ISO bounds, inclusive', () => {
    const records = [rec('2026-08-01T09:59:59.999Z'), rec('2026-08-01T10:00:00.000Z'), rec('2026-08-01T10:00:01.000Z')];
    const kept = filterByWindow(records, '2026-08-01T10:00:00.000Z', '2026-08-01T10:00:01.000Z');
    expect(kept.map(r => r.timestamp)).toEqual(['2026-08-01T10:00:00.000Z', '2026-08-01T10:00:01.000Z']);
  });

  it('reads a date-only bound as the whole day', () => {
    const records = [rec(local(2026, 8, 1, 0, 0)), rec(local(2026, 8, 1, 23, 59)), rec(local(2026, 8, 2, 0, 0))];
    const kept = filterByWindow(records, '2026-08-01', '2026-08-01');
    expect(kept).toHaveLength(2);
  });

  it('accepts one bound alone', () => {
    const records = [rec(local(2026, 7, 31, 23, 59, 59)), rec(local(2026, 8, 1, 0, 0, 1))];
    expect(filterByWindow(records, '2026-08-01', '')).toHaveLength(1);
    expect(filterByWindow(records, '', '2026-07-31')).toHaveLength(1);
  });

  it('throws InvalidWindowError on a malformed bound instead of emptying the window', () => {
    expect(() => filterByWindow([], 'nonsense')).toThrow(InvalidWindowError);
    expect(() => filterByWindow([], '', 'yesterday')).toThrow(InvalidWindowError);
  });
});

describe('computeExperimentMetrics: calls included in a subscription (ROUT-1338)', () => {
  const sub = (over: { [K in keyof UsageRecord]?: UsageRecord[K] | undefined } = {}) => record({ billing: 'subscription', cost: 0, ...over });

  it('counts them per variant and for the experiment, over the successful calls, the cost untouched', () => {
    const m = computeExperimentMetrics(experiment(), [
      sub(), sub(), sub({ outcome: 'error' }),
      record({ experimentVariantId: 'v-b', cost: 0.2 }), sub({ experimentVariantId: 'v-b' }),
    ]);
    expect(m).toMatchObject({ subscriptionCalls: 3, subscriptionOnly: false });
    expect(m.variants[0]).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: true, cost: 0 });
    expect(m.variants[1]).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: false, cost: 0.2 });
  });

  it('an experiment with no calls is not subscription only', () => {
    expect(computeExperimentMetrics(experiment(), [])).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false });
  });
});
