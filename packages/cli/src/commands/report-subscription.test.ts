import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) { super(message); this.name = 'ApiError'; }
  },
}));

import { makeReportCommand } from './report.js';

const strip = (v: string) => v.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
afterEach(() => vi.clearAllMocks());

async function run(...args: string[]): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  try {
    const cmd = makeReportCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['node', 'report', ...args]);
  } catch (e) { if (!(e instanceof Error) || e.message !== 'exit') throw e; }
  return { out: strip(out.join('\n')), err: strip(err.join('\n')) };
}

const SUB = { subscriptionCalls: 2, subscriptionOnly: true };
const NONE = { subscriptionCalls: 0, subscriptionOnly: false };
const usage = (byModel: Record<string, unknown>, summary: Record<string, unknown>) => ({
  summary: { totalCalls: 3, successCalls: 3, errorCalls: 0, ...summary },
  byModel, records: [],
});
const mt = { inputTokens: 10, outputTokens: 5, errors: 0 };

describe('report usage with subscription calls (ROUT-1147)', () => {
  it('only subscription calls: no $0 in the row, the total or the breakdown', async () => {
    mockApi.mockResolvedValue(usage(
      { 'anthropic-oauth/sonnet': { ...mt, calls: 2, cost: 0, ...SUB } },
      { totalCost: 0, ...SUB, completionCalls: 2, completionCost: 0, completionSubscriptionCalls: 2, completionSubscriptionOnly: true },
    ));
    const { out } = await run('usage');
    expect(out).toContain('Total: Included in subscription');
    expect(out.split('\n').find(l => l.includes('anthropic-oauth/sonnet'))).toContain('subscription');
    expect(out).toContain('completion: 2 calls / Included in subscription');
    expect(out).not.toContain('$0');
  });

  it('mixed: the amount and the number of calls included, a free model stays $0', async () => {
    mockApi.mockResolvedValue(usage(
      { 'anthropic-oauth/sonnet': { ...mt, calls: 1, cost: 0, subscriptionCalls: 1, subscriptionOnly: true }, 'openai/gpt-4o': { ...mt, calls: 1, cost: 0.5, ...NONE }, 'ollama/llama3': { ...mt, calls: 1, cost: 0, ...NONE } },
      { totalCost: 0.5, subscriptionCalls: 1, subscriptionOnly: false },
    ));
    const { out } = await run('usage');
    expect(out).toContain('Total: $0.500000 USD + 1 call included in subscription');
    expect(out.split('\n').find(l => l.includes('ollama/llama3'))).toContain('$0');
  });

  it('a service without the fields prints what it did before', async () => {
    mockApi.mockResolvedValue(usage({ 'openai/gpt-4o': { ...mt, calls: 3, cost: 0.5 } }, { totalCost: 0.5 }));
    expect((await run('usage')).out).toContain('Total: $0.500000 USD');
  });

  it('--group-by: the cost cell says subscription', async () => {
    const f = { calls: 2, errors: 0, inputTokens: 1, outputTokens: 1, cachedInputTokens: null, cacheCreationInputTokens: null, unknownCacheCalls: 0, latencyMedianMs: 1, latencyP95Ms: 2, cost: 0, ...SUB };
    mockApi.mockResolvedValue({ groupBy: 'model', window: { from: 'a', to: 'b' }, totals: f, rows: [{ key: 'm1', ...f }] });
    const { out } = await run('usage', '--group-by', 'model');
    expect(out.split('\n').find(l => l.includes('m1'))).toContain('subscription');
    expect(out).not.toContain('$0');
  });

  it('--json passes the service fields unchanged', async () => {
    const body = usage({ m: { ...mt, calls: 2, cost: 0, ...SUB } }, { totalCost: 0, ...SUB });
    mockApi.mockResolvedValue(body);
    expect(JSON.parse((await run('usage', '--json')).out)).toEqual(body);
  });

  it('a role without report:read is refused as before', async () => {
    mockApi.mockRejectedValue(new Error('Forbidden: missing permission report:read'));
    expect((await run('usage')).err).toContain('report:read');
  });
});

describe('other report views with subscription calls (ROUT-1147)', () => {
  it('calls: the record cell says subscription only for a successful subscription record', async () => {
    mockApi.mockResolvedValue({ summary: { totalCalls: 2 }, byModel: {}, records: [
      { timestamp: '2026-01-01T00:00:00Z', routerId: 'proj-abc', modelId: 'sub-model', inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 3, outcome: 'success', billing: 'subscription' },
      { timestamp: '2026-01-01T00:00:01Z', routerId: 'proj-abc', modelId: 'free-model', inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 3, outcome: 'success' },
    ] });
    const lines = (await run('calls')).out.split('\n');
    expect(lines.find(l => l.includes('sub-model'))).toContain('subscription');
    expect(lines.find(l => l.includes('free-model'))).toContain('$0');
  });

  it('leaderboard and sessions: subscription instead of $0', async () => {
    mockApi.mockResolvedValue([{ modelId: 'sub-model', provider: 'p', totalRequests: 2, successRate: 1, avgLatencyMs: 5, avgCostPer1kTokens: 0, totalCost: 0, ...SUB }]);
    const lb = (await run('leaderboard')).out;
    expect(lb).toContain('subscription');
    expect(lb).not.toContain('$0');
    mockApi.mockResolvedValue({ sessions: [{ sessionId: 'sess-aabbccddeeff1122', routerId: 'proj-abc123456789', requests: 2, totalCost: 0, firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:05:00Z', ...SUB }] });
    const ss = (await run('sessions')).out;
    expect(ss).toContain('subscription');
    expect(ss).not.toContain('$0');
  });

  it('timeline: events, request cells and the totals line', async () => {
    const group = { id: 'trace-1', startedAt: '2026-01-01T10:00:00.000Z', endedAt: '2026-01-01T10:00:03.000Z', durationMs: 3000, routerId: 'r-id-1', outcome: 'success', attempts: 1, fallback: false, correlated: true, cost: 0, ...SUB,
      events: [{ id: 'e1', recordId: 'r1', timestamp: '2026-01-01T10:00:01.000Z', kind: 'attempt', attempt: 1, final: true, outcome: 'success', durationMs: 5, cost: 0, modelId: 'sub-model', billing: 'subscription' }] };
    mockApi.mockResolvedValue({ groups: [group], inFlight: [], totals: { groups: 1, requests: 1, events: 1, cost: 0, ...SUB, unpricedCalls: 0, eventsByKind: { attempt: 1 } }, pagination: { totalRecords: 1 } });
    const list = (await run('timeline')).out;
    expect(list).toContain('subscription');
    expect(list).toContain('Included in subscription');
    expect(list).not.toContain('$0');
    mockApi.mockResolvedValue(group);
    const one = (await run('timeline', 'trace-1')).out;
    expect(one).toContain('Cost:     Included in subscription');
  });

  it('a role without report:read is refused on leaderboard and sessions as before', async () => {
    mockApi.mockRejectedValue(new Error('Forbidden: missing permission report:read'));
    expect((await run('leaderboard')).err).toContain('report:read');
    expect((await run('sessions')).err).toContain('report:read');
  });
});
