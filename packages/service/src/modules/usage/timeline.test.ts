import { describe, it, expect } from 'vitest';
import type { ActivityRecord, UsageRecord } from '@routerly/shared';
import { groupTimeline, filterGroups, timelineTotals, knownCost, unpricedCalls, unknownTokenCalls, unknownCostCalls, isClientText, isBaselineRecord, requestSummary, subscriptionCalls, subscriptionOnly } from './timeline.js';

let n = 0;
function rec(o: Partial<UsageRecord> = {}): UsageRecord {
  n++;
  return {
    id: `r${n}`, timestamp: `2026-01-01T10:00:${String(n % 60).padStart(2, '0')}.000Z`, routerId: 'rt1', modelId: 'm1',
    inputTokens: 10, outputTokens: 5, cost: 0.01, latencyMs: 100, outcome: 'success', callType: 'completion', ...o,
  };
}
const act = (o: Partial<ActivityRecord> = {}): ActivityRecord => ({
  id: `a${++n}`, timestamp: '2026-01-01T11:00:00.000Z', kind: 'mcp', outcome: 'success', durationMs: 20, name: 'list_routers', ...o,
});

describe('groupTimeline', () => {
  it('groups records of one traceId; fallback = ordered routing + failed attempt 1 + final attempt 2', () => {
    const groups = groupTimeline([
      rec({ id: 'b', traceId: 't1', timestamp: '2026-01-01T10:00:02.000Z', outcome: 'error', errorMessage: 'upstream 500', cost: 0, modelId: 'm1' }),
      rec({ id: 'c', traceId: 't1', timestamp: '2026-01-01T10:00:03.000Z', modelId: 'm2', ttftMs: 40 }),
      rec({ id: 'a', traceId: 't1', timestamp: '2026-01-01T10:00:01.000Z', callType: 'routing', cost: 0.002 }),
    ], []);
    expect(groups).toHaveLength(1);
    const g = groups[0]!;
    expect(g.id).toBe('t1');
    expect(g.correlated).toBe(true);
    expect(g.events.map((e) => [e.id, e.kind, e.attempt, e.final])).toEqual([
      ['a', 'routing', undefined, undefined],
      ['b', 'attempt', 1, undefined],
      ['c', 'attempt', 2, true],
    ]);
    expect(g.attempts).toBe(2);
    expect(g.fallback).toBe(true);
    expect(g.outcome).toBe('success');
    expect(g.events[1]).toMatchObject({ errorMessage: 'upstream 500', outcome: 'error' });
    expect(g.events[2]).toMatchObject({ ttftMs: 40, recordId: 'c' });
  });

  it('a guardrail judge with the traceId joins the group of its request, auxiliary kind unchanged (ROUT-1297)', () => {
    const groups = groupTimeline([
      rec({ id: 'c', traceId: 't7', auxiliary: 'title' }),
      rec({ id: 'g', traceId: 't7', callType: 'guardrail', auxiliary: 'title', timestamp: '2026-01-01T09:59:59.000Z' }),
    ], []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.events.map((e) => [e.recordId, e.kind])).toEqual([['g', 'guardrail'], ['c', 'attempt']]);
    expect(groups[0]!.auxiliary).toBe('title');
  });

  it('carries the time to the first answer token as recorded, absent on older records (ROUT-1331)', () => {
    const [g] = groupTimeline([rec({ id: 'new', traceId: 't8', ttftMs: 40, answerTtftMs: 90 })], []);
    expect(g!.events[0]).toMatchObject({ ttftMs: 40, answerTtftMs: 90 });
    const [old] = groupTimeline([rec({ id: 'old', traceId: 't7', ttftMs: 40 })], []);
    expect(old!.events[0]).not.toHaveProperty('answerTtftMs');
  });

  it('drops the ttft an old non-streamed record stored as its whole latency (ROUT-1297)', () => {
    const [g] = groupTimeline([rec({ id: 'old', traceId: 't9', ttftMs: 100, latencyMs: 100 })], []);
    expect(g!.events[0]).not.toHaveProperty('ttftMs');
  });

  it('routing + guardrail + judge calls become their own kinds and are not attempts', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', callType: 'routing' }), rec({ traceId: 't', callType: 'guardrail' }),
      rec({ traceId: 't', callType: 'judge' }), rec({ traceId: 't' }),
    ], []);
    expect(g!.events.map((e) => e.kind).sort()).toEqual(['attempt', 'guardrail', 'judge', 'routing']);
    expect(g!.attempts).toBe(1);
    expect(g!.fallback).toBe(false);
  });

  it('a routing call carries its routing memory on the event, and the others none (ROUT-1301)', () => {
    const memory = { turn: 2, loggedTurns: 1, state: 'continued' as const };
    const [g] = groupTimeline([rec({ traceId: 't', callType: 'routing', routingMemory: memory }), rec({ traceId: 't', callType: 'routing' })], []);
    const [withMemory, without] = g!.events.filter((e) => e.kind === 'routing');
    expect(withMemory!.routingMemory).toEqual(memory);
    expect(without).not.toHaveProperty('routingMemory');
  });

  it('two routing calls to the same model carry what each decided for (ROUT-1000)', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', callType: 'routing', modelId: 'small', purpose: 'llm' }),
      rec({ traceId: 't', callType: 'routing', modelId: 'small', purpose: 'call-config' }),
      rec({ traceId: 't', callType: 'routing', modelId: 'small' }),
      rec({ traceId: 't' }),
    ], []);
    expect(g!.events.filter((e) => e.kind === 'routing').map((e) => e.purpose)).toEqual(['llm', 'call-config', undefined]);
    expect(g!.events.find((e) => e.kind === 'attempt')).not.toHaveProperty('purpose');
  });

  it('a record with no callType is a completion attempt (legacy)', () => {
    const { callType: _c, ...legacy } = rec({ traceId: 't' });
    expect(groupTimeline([legacy as UsageRecord], [])[0]!.events[0]!.kind).toBe('attempt');
  });

  it('blocked by a guardrail: outcome blocked, blockedBy kept, no attempt', () => {
    const [g] = groupTimeline([rec({ traceId: 't', callType: 'guardrail', outcome: 'blocked', blockedBy: 'no-pii', cost: 0 })], []);
    expect(g!.outcome).toBe('blocked');
    expect(g!.events[0]).toMatchObject({ kind: 'guardrail', blockedBy: 'no-pii' });
    expect(g!.attempts).toBe(0);
    expect(g!.events[0]!.final).toBeUndefined();
  });

  it('all attempts failed: outcome is the last attempt outcome, no final', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:01.000Z', outcome: 'error', cost: 0 }),
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:02.000Z', outcome: 'timeout', cost: 0 }),
    ], []);
    expect(g!.outcome).toBe('timeout');
    expect(g!.events.some((e) => e.final)).toBe(false);
    expect(g!.fallback).toBe(true);
  });

  // RLY-739: the model answered, then the answer was refused: the client got the block, and no other model was tried.
  it.each([
    ['a judge over budget', { callType: 'completion' as const, blockedBy: 'budget' }],
    ['a response rule', { callType: 'guardrail' as const, blockedBy: 'regex:x' }],
  ])('an answer refused by %s: the request is blocked, not a fallback', (_name, refusal) => {
    const [g] = groupTimeline([
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:01.000Z' }),
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:02.000Z', outcome: 'blocked', cost: 0, ...refusal }),
    ], []);
    expect(g).toMatchObject({ outcome: 'blocked', attempts: 1, fallback: false });
    expect(g!.events[1]!.kind).toBe('guardrail');
    expect(g!.events[1]!.attempt).toBeUndefined();
  });

  it('a limit that refused the request before any model answered stays its attempt', () => {
    const [g] = groupTimeline([rec({ traceId: 't', outcome: 'blocked', blockedBy: 'budget', cost: 0 })], []);
    expect(g).toMatchObject({ outcome: 'blocked', attempts: 1 });
    expect(g!.events[0]!.kind).toBe('attempt');
  });

  it('a block wins over a later error when nothing answered', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:01.000Z', callType: 'guardrail', outcome: 'blocked', cost: 0 }),
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:02.000Z', outcome: 'error', cost: 0 }),
    ], []);
    expect(g!.outcome).toBe('blocked');
  });

  it('unknown cost stays null and is never 0; the group cost is null when every cost is unknown', () => {
    const [g] = groupTimeline([rec({ traceId: 't', cost: null })], []);
    expect(g!.events[0]!.cost).toBeNull();
    expect(g!.cost).toBeNull();
  });

  it('group cost sums known costs and ignores unknown ones', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', callType: 'routing', cost: 0.5 }), rec({ traceId: 't', cost: null }), rec({ traceId: 't', cost: 0.25 }),
    ], []);
    expect(g!.cost).toBeCloseTo(0.75, 10);
  });

  it('a failed attempt carrying a cost does not count, as in /api/usage', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', outcome: 'error', cost: 9 }), rec({ traceId: 't', cost: 1 }),
    ], []);
    expect(g!.cost).toBe(1);
  });

  it('records without traceId are single uncorrelated groups, never merged', () => {
    const groups = groupTimeline([rec({ sessionId: 's' }), rec({ sessionId: 's' })], []);
    expect(groups).toHaveLength(2);
    expect(groups.every((g) => !g.correlated && g.events.length === 1)).toBe(true);
    expect(groups.map((g) => g.id).sort()).toEqual(groups.map((g) => g.events[0]!.id).sort());
  });

  it('activity events are single uncorrelated groups carrying userId, name and status; cost null', () => {
    const groups = groupTimeline([], [
      act({ userId: 'u1', name: 'list_routers' }),
      act({ kind: 'proxy', name: 'GET /v1/models', status: 200, routerId: 'rt1', tokenId: 'tk' }),
    ]);
    const mcp = groups.find((g) => g.events[0]!.kind === 'mcp')!;
    const proxy = groups.find((g) => g.events[0]!.kind === 'proxy')!;
    expect(mcp).toMatchObject({ userId: 'u1', correlated: false, cost: null, attempts: 0 });
    expect(mcp.events[0]).toMatchObject({ name: 'list_routers', cost: null });
    const viaGateway = groupTimeline([], [act({ gatewayId: 'main', serverId: 'demo', secretName: 'Claude' }), act({ gatewayId: 'main', anonymous: true })]);
    expect(viaGateway.flatMap((g) => g.events).map((e) => [e.gatewayId, e.secretName ?? (e.anonymous ? 'anon' : '')]).sort()).toEqual([['main', 'Claude'], ['main', 'anon']]);
    expect(proxy).toMatchObject({ routerId: 'rt1', tokenId: 'tk' });
    expect(proxy.events[0]).toMatchObject({ name: 'GET /v1/models', status: 200, cost: null });
  });

  it('carries router/token/session/end-user from the records and spans startedAt..endedAt', () => {
    const [g] = groupTimeline([
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:01.000Z', latencyMs: 200, tokenId: 'tk', sessionId: 's', endUserId: 'eu' }),
      rec({ traceId: 't', timestamp: '2026-01-01T10:00:03.000Z', latencyMs: 100 }),
    ], []);
    expect(g).toMatchObject({ routerId: 'rt1', tokenId: 'tk', sessionId: 's', endUserId: 'eu' });
    expect(g!.startedAt).toBe('2026-01-01T10:00:00.800Z');
    expect(g!.endedAt).toBe('2026-01-01T10:00:03.000Z');
    expect(g!.durationMs).toBe(2200);
  });

  it('carries the experiment and the variant of the request (ROUT-1304), absent outside an experiment', () => {
    const [g] = groupTimeline([rec({ traceId: 't', experimentId: 'e1', experimentVariantId: 'v-a' })], []);
    expect(g).toMatchObject({ experimentId: 'e1', experimentVariantId: 'v-a' });
    const [plain] = groupTimeline([rec({ traceId: 't2' })], []);
    expect(plain).not.toHaveProperty('experimentId');
    expect(plain).not.toHaveProperty('experimentVariantId');
  });

  it('recognises a request left with only the experiment token by the attribution migration (ROUT-1022)', () => {
    const experiments = [{ id: 'e1', tokens: [{ id: 'tk-exp' }] }];
    const [g] = groupTimeline([rec({ traceId: 't', tokenId: 'tk-exp' })], [], experiments);
    expect(g).toMatchObject({ experimentId: 'e1' });
    expect(g).not.toHaveProperty('experimentVariantId');
    const [other] = groupTimeline([rec({ traceId: 't2', tokenId: 'tk-router' })], [], experiments);
    expect(other).not.toHaveProperty('experimentId');
  });

  it('orders groups most recent first', () => {
    const groups = groupTimeline([], [act({ id: 'old', timestamp: '2026-01-01T09:00:00.000Z' }), act({ id: 'new', timestamp: '2026-01-01T12:00:00.000Z' })]);
    expect(groups.map((g) => g.id)).toEqual(['new', 'old']);
  });

  it('returns no group for empty input', () => {
    expect(groupTimeline([], [])).toEqual([]);
  });
});

describe('filterGroups / timelineTotals', () => {
  const groups = () => groupTimeline([
    rec({ traceId: 'ok', cost: 0.1 }),
    rec({ traceId: 'bad', outcome: 'error', cost: 0 }),
    rec({ traceId: 'blk', callType: 'guardrail', outcome: 'blocked', cost: 0 }),
  ], [act()]);

  it('filters by kind (any event of the kind) and by outcome, with error = neither success nor blocked', () => {
    expect(filterGroups(groups(), { kind: 'mcp' })).toHaveLength(1);
    expect(filterGroups(groups(), { kind: 'guardrail' }).map((g) => g.id)).toEqual(['blk']);
    expect(filterGroups(groups(), { outcome: 'error' }).map((g) => g.id)).toEqual(['bad']);
    expect(filterGroups(groups(), { outcome: 'blocked' }).map((g) => g.id)).toEqual(['blk']);
    expect(filterGroups(groups(), { outcome: 'all', kind: 'all' })).toHaveLength(4);
  });

  it('totals: counts by kind and cost = the /api/usage summary.totalCost rule (success only, unknown = 0)', () => {
    const usage = [
      rec({ traceId: 'a', callType: 'routing', cost: 0.2 }), rec({ traceId: 'a', cost: 0.3 }),
      rec({ traceId: 'b', outcome: 'error', cost: 5 }), rec({ cost: null }),
    ];
    const t = timelineTotals(groupTimeline(usage, [act()]));
    const usageTotal = usage.filter((r) => r.outcome === 'success').reduce((s, r) => s + (r.cost ?? 0), 0);
    expect(t.cost).toBeCloseTo(usageTotal, 10);
    expect(t).toMatchObject({ groups: 4, events: 5, eventsByKind: { routing: 1, attempt: 3, mcp: 1 } });
  });

  it('totals: MCP / proxy activity is an event, never a request, a cost or an unpriced call (ROUT-588)', () => {
    const onlyMcp = timelineTotals(groupTimeline([], [act(), act({ id: 'a2', kind: 'proxy', name: 'GET /x' })]));
    expect(onlyMcp).toMatchObject({ groups: 2, requests: 0, events: 2, cost: 0, unpricedCalls: 0, eventsByKind: { mcp: 1, proxy: 1 } });
    const mixed = timelineTotals(groupTimeline([rec({ cost: null }), rec({ cost: 0.1 })], [act()]));
    expect(mixed).toMatchObject({ groups: 3, requests: 2, events: 3, unpricedCalls: 1 });
    expect(mixed.cost).toBeCloseTo(0.1, 10);
  });

  it('totals: a call without a token count is not an unpriced call, it is counted by its own cause (ROUT-663)', () => {
    const t = timelineTotals(groupTimeline([
      rec({ cost: null, tokensUnknown: true, inputTokens: 0, outputTokens: 0 }),
      rec({ cost: null }),
      rec({ cost: 0.2 }),
    ], []));
    expect(t).toMatchObject({ requests: 3, unpricedCalls: 1, unknownTokenCalls: 1 });
    expect(t.cost).toBeCloseTo(0.2, 10);
    expect(unpricedCalls([{ cost: null, tokensUnknown: true }, { cost: null }, { cost: 1 }])).toBe(1);
    expect(unknownTokenCalls([{ tokensUnknown: true }, {}, { tokensUnknown: false }])).toBe(1);
  });
});

describe('knownCost (ROUT-778)', () => {
  it('sums known costs, is null only when there are calls and none is priced, 0 for no calls', () => {
    expect(knownCost([])).toBe(0);
    expect(knownCost([{ cost: null }, {}])).toBeNull();
    expect(knownCost([{ cost: null }, { cost: 0.25 }, { cost: 0 }])).toBe(0.25);
    expect(knownCost([{ cost: 0 }])).toBe(0);
  });
});

describe('quotaFallback (ROUT-1066)', () => {
  const entry = (message: string, details: Record<string, unknown> = {}, router?: { id: string; name: string }) =>
    ({ panel: 'router-response', message, details, ...(router ? { router } : {}) });
  const fallback = (action: string, quotaModel?: boolean, router?: { id: string; name: string }) =>
    entry('router:fallback', { action, model: 'm1', reason: 'HTTP 500', ...(quotaModel === undefined ? {} : { quotaModel }) }, router);
  const call = (trace: ReturnType<typeof entry>[] | undefined, final: Partial<UsageRecord> = {}) => groupTimeline([
    rec({ traceId: 'q', outcome: 'error', cost: 0, timestamp: '2026-01-01T10:00:01.000Z' }),
    rec({ traceId: 'q', modelId: 'm2', timestamp: '2026-01-01T10:00:02.000Z', ...(trace ? { trace } : {}), ...final }),
  ], [])[0]!;

  it('true when the last decision moved to a quota model that answered', () => {
    expect(call([fallback('next', true)]).quotaFallback).toBe(true);
    expect(call([fallback('next', false), fallback('next', true)]).quotaFallback).toBe(true);
  });

  it('a retry on the same quota model keeps the flag', () => {
    expect(call([fallback('next', true), entry('router:fallback', { action: 'retry', model: 'm2' })]).quotaFallback).toBe(true);
  });

  it('a budget check that lets the next model through keeps the flag', () => {
    expect(call([fallback('next', true), entry('budget:checked', { model: 'm2', allowed: true })]).quotaFallback).toBe(true);
  });

  it.each([
    ['the answer is not from a quota model', [fallback('next', false)]],
    ['the entry predates the quota flag', [fallback('next')]],
    ['a later fallback left the quota model', [fallback('next', true), fallback('next', false)]],
    ['the loop was exhausted after it', [fallback('next', true), fallback('exhausted')]],
    ['the strategy aborted', [fallback('abort')]],
    ['no fallback at all', [entry('model:success')]],
    ['the next model was skipped for budget by the executor', [fallback('next', true), entry('model:skipped', { reason: 'budget_exhausted' })]],
    ['the next model was dropped by the budget pre-check', [fallback('next', true), entry('budget:checked', { model: 'm2', allowed: false })]],
    ['another candidate router of an orchestrator was tried after it', [
      fallback('next', true, { id: 'a', name: 'A' }), entry('budget:checked', { model: 'm3', allowed: true }, { id: 'b', name: 'B' }),
    ]],
  ])('absent, never false, when %s', (_name, trace) => {
    expect(call(trace)).not.toHaveProperty('quotaFallback');
  });

  it('absent without a trace, and when the request did not succeed', () => {
    expect(call(undefined)).not.toHaveProperty('quotaFallback');
    expect(call([fallback('next', true)], { outcome: 'error' })).not.toHaveProperty('quotaFallback');
  });

  // The refusal of an answer is written as a guardrail record by a response rule and as a completion by a judge
  // over budget (RLY-739): the request did not succeed in either case, whatever the answering model was.
  it.each(['guardrail', 'completion'] as const)('absent when the answer of the quota model was refused (%s record)', (callType) => {
    const g = groupTimeline([
      rec({ traceId: 'q', outcome: 'error', cost: 0, timestamp: '2026-01-01T10:00:01.000Z' }),
      rec({ traceId: 'q', modelId: 'm2', timestamp: '2026-01-01T10:00:02.000Z', trace: [fallback('next', true)] }),
      rec({ traceId: 'q', modelId: 'm2', callType, outcome: 'blocked', cost: 0, timestamp: '2026-01-01T10:00:03.000Z' }),
    ], [])[0]!;
    expect(g.outcome).toBe('blocked');
    expect(g).not.toHaveProperty('quotaFallback');
  });

  it('read from the answering call, not from a judge call of the same request', () => {
    const [g] = groupTimeline([
      rec({ traceId: 'j', callType: 'guardrail', trace: [fallback('next', true)] }),
      rec({ traceId: 'j', trace: [entry('model:success')] }),
    ], []);
    expect(g).not.toHaveProperty('quotaFallback');
  });
});

describe('requestSummary (ROUT-992)', () => {
  it('sums the calls of one request: outcomes, distinct models in order of use, tokens of every model call, unpriced successes', () => {
    const records = [
      rec({ id: 's1', traceId: 'ts', callType: 'routing', modelId: 'judge', inputTokens: 20, outputTokens: 2, cachedInputTokens: 5 }),
      rec({ id: 's2', traceId: 'ts', modelId: 'm1', outcome: 'error', inputTokens: 0, outputTokens: 0 }),
      rec({ id: 's3', traceId: 'ts', modelId: 'm2', outcome: 'blocked', inputTokens: 0, outputTokens: 0 }),
      rec({ id: 's4', traceId: 'ts', modelId: 'm2', cost: null, inputTokens: 100, outputTokens: 40, cachedInputTokens: 60, cacheCreationInputTokens: 10 }),
      rec({ id: 's5', traceId: 'ts', modelId: 'm1', tokensUnknown: true, cost: null, inputTokens: 0, outputTokens: 0 }),
    ];
    const group = groupTimeline(records, [])[0]!;
    expect(requestSummary(group, records)).toEqual({
      calls: 5, succeeded: 3, failed: 1, blocked: 1,
      models: ['judge', 'm1', 'm2'],
      tokens: { calls: 5, inputTokens: 120, cachedInputTokens: 65, cacheCreationInputTokens: 10, outputTokens: 42, unknownTokenCalls: 1 },
      unpricedCalls: 1, subscriptionCalls: 0, subscriptionOnly: false,
    });
  });

  it('an activity event counts as a call with no model and no tokens', () => {
    const group = groupTimeline([], [act({ outcome: 'error' })])[0]!;
    expect(requestSummary(group, [])).toEqual({
      calls: 1, succeeded: 0, failed: 1, blocked: 0, models: [],
      tokens: { calls: 0, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 0 },
      unpricedCalls: 0, subscriptionCalls: 0, subscriptionOnly: false,
    });
  });
});

describe('unknown cost (RLY-774)', () => {
  it('isClientText: the client text calls only; routing, embeddings and records with no type are decided by callType and requestType', () => {
    expect(isClientText({ callType: 'routing' })).toBe(false);
    expect(isClientText({})).toBe(true);
    expect(isClientText({ callType: 'completion' })).toBe(true);
    expect(isClientText({ callType: 'completion', requestType: 'chat' })).toBe(true);
    expect(isClientText({ callType: 'completion', requestType: 'completion' })).toBe(true);
    expect(isClientText({ callType: 'completion', requestType: 'embedding' })).toBe(false);
  });

  it('isBaselineRecord: a successful client text call that names a configured model', () => {
    expect(isBaselineRecord(rec({ modelResolved: true, outcome: 'error' }))).toBe(false);
    expect(isBaselineRecord(rec())).toBe(false);
    expect(isBaselineRecord(rec({ modelResolved: true, requestType: 'chat' }))).toBe(true);
    expect(isBaselineRecord(rec({ priceInput: 1 }))).toBe(true);
  });

  it('unknownCostCalls: a successful call with no cost, except one included in a subscription', () => {
    expect(unknownCostCalls([{ cost: null }])).toBe(1);
    expect(unknownCostCalls([{ cost: null, billing: 'subscription' }])).toBe(0);
    expect(unknownCostCalls([{ cost: 0 }])).toBe(0);
    expect(unknownCostCalls([{ cost: null, tokensUnknown: true }])).toBe(1);
    expect(unknownCostCalls([])).toBe(0);
  });

  it('a failed call at cost 0 and a successful one with no price: the group cost is unknown, not $0', () => {
    const [g] = groupTimeline([
      rec({ id: 'x1', traceId: 't9', timestamp: '2026-01-01T10:00:01.000Z', outcome: 'error', cost: 0 }),
      rec({ id: 'x2', traceId: 't9', timestamp: '2026-01-01T10:00:02.000Z', cost: null }),
    ], []);
    expect(g).toMatchObject({ cost: null, unknownCostCalls: 1, unpricedCalls: 1, unknownTokenCalls: 0 });
  });

  it('only failed or blocked calls: the group cost is 0, nothing unknown', () => {
    const [failed] = groupTimeline([rec({ id: 'y1', traceId: 't10', outcome: 'error', cost: null })], []);
    expect(failed).toMatchObject({ cost: 0, unknownCostCalls: 0 });
    const [both] = groupTimeline([
      rec({ id: 'y2', traceId: 't11', timestamp: '2026-01-01T10:00:01.000Z', outcome: 'error', cost: null }),
      rec({ id: 'y3', traceId: 't11', timestamp: '2026-01-01T10:00:02.000Z', outcome: 'blocked', cost: null }),
    ], []);
    expect(both).toMatchObject({ cost: 0, unknownCostCalls: 0 });
  });

  it('a known cost and a successful call with no price: the cost is the known part, the unknown call is counted', () => {
    const [g] = groupTimeline([
      rec({ id: 'z1', traceId: 't12', timestamp: '2026-01-01T10:00:01.000Z', cost: 0.25 }),
      rec({ id: 'z2', traceId: 't12', timestamp: '2026-01-01T10:00:02.000Z', cost: null }),
    ], []);
    expect(g).toMatchObject({ cost: 0.25, unknownCostCalls: 1 });
  });

  it('a successful call with no token count is unknown cost and unknown tokens, never unpriced', () => {
    const [g] = groupTimeline([rec({ id: 'w1', traceId: 't13', cost: null, tokensUnknown: true })], []);
    expect(g).toMatchObject({ cost: null, unknownCostCalls: 1, unknownTokenCalls: 1, unpricedCalls: 0 });
  });

  it('a group of MCP or proxy activity only: no cost, no count', () => {
    const [g] = groupTimeline([], [act()]);
    expect(g).toMatchObject({ cost: null, unpricedCalls: 0, unknownTokenCalls: 0, unknownCostCalls: 0 });
  });
});

describe('calls included in a subscription (ROUT-1338)', () => {
  const sub = (o: Partial<UsageRecord> = {}) => rec({ billing: 'subscription', cost: null as never, modelId: 'copilot', ...o });
  const paid = (o: Partial<UsageRecord> = {}) => rec({ cost: 0.5, ...o });
  const noPrice = (o: Partial<UsageRecord> = {}) => rec({ cost: null as never, ...o });

  it('a subscription call with no cost is a known 0, outside unpricedCalls; a call with no price stays in it', () => {
    expect(knownCost([sub()])).toBe(0);
    expect(knownCost([sub(), paid()])).toBe(0.5);
    expect(unpricedCalls([sub()])).toBe(0);
    expect(knownCost([sub(), noPrice()])).toBe(0);
    expect(unpricedCalls([sub(), noPrice()])).toBe(1);
    expect(knownCost([noPrice()])).toBeNull();
    expect(unpricedCalls([sub({ tokensUnknown: true }), noPrice({ tokensUnknown: true })])).toBe(0);
  });

  it('a failed or blocked call of a subscription model is neither a known cost nor a subscription call', () => {
    const failed = [sub({ outcome: 'error' }), sub({ outcome: 'blocked' })];
    expect(knownCost(failed)).toBeNull();
    expect(subscriptionCalls(failed)).toBe(0);
    expect(subscriptionOnly(failed)).toBe(false);
    expect(subscriptionCalls([sub(), ...failed])).toBe(1);
    expect(subscriptionOnly([sub(), ...failed])).toBe(true);
  });

  it('counts the subscription calls; subscriptionOnly is false on an empty set and on a mixed one', () => {
    expect(subscriptionCalls([])).toBe(0);
    expect(subscriptionOnly([])).toBe(false);
    expect(subscriptionOnly([sub(), sub()])).toBe(true);
    expect(subscriptionOnly([sub(), paid()])).toBe(false);
    expect(subscriptionCalls([sub(), paid(), sub()])).toBe(2);
    // A free model at 0 (no `billing`) and an oauth model with a price are not subscription calls.
    expect(subscriptionCalls([rec({ cost: 0 }), paid()])).toBe(0);
  });

  it('the group, the totals and the recap carry the two fields; the event carries billing; activity is never a subscription call', () => {
    const records = [sub({ id: 'a', traceId: 't' }), sub({ id: 'b', traceId: 't', callType: 'routing' }), paid({ id: 'c', traceId: 'u' }), noPrice({ id: 'd', traceId: 'u' })];
    const groups = groupTimeline(records, [act()]);
    const t = groups.find((g) => g.id === 't')!;
    expect(t).toMatchObject({ cost: 0, subscriptionCalls: 2, subscriptionOnly: true });
    expect(t.events.map((e) => e.billing)).toEqual(['subscription', 'subscription']);
    expect(groups.find((g) => g.id === 'u')).toMatchObject({ cost: 0.5, subscriptionCalls: 0, subscriptionOnly: false });
    expect(groups.find((g) => g.events[0]!.kind === 'mcp')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false });
    expect(timelineTotals(groups)).toMatchObject({ cost: 0.5, unpricedCalls: 1, subscriptionCalls: 2, subscriptionOnly: false });
    expect(timelineTotals(groups.filter((g) => g.id === 't'))).toMatchObject({ cost: 0, unpricedCalls: 0, subscriptionCalls: 2, subscriptionOnly: true });
    expect(timelineTotals([])).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false });
    expect(requestSummary(t, records.slice(0, 2))).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: true, unpricedCalls: 0 });
  });
});
