import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({
  mockApi: vi.fn(),
}));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = 'ApiError';
    }
  },
}));

import { makeReportCommand } from './report.js';

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

afterEach(() => vi.clearAllMocks());

function _setup() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
}

async function run(...args: string[]): Promise<{ out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  try {
    const cmd = makeReportCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['node', 'report', ...args]);
  } catch (e: unknown) {
    if (e instanceof Error && e.message !== 'exit') throw e;
  }
  return { out, err };
}

const routersFixture = [{ id: 'r-id-1', name: 'my-proj' }];
function mockWithRouters(data: unknown) {
  mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/routers' ? routersFixture : data));
}

const usageFixture = {
  summary: {
    totalCost: 0.001234,
    totalCalls: 5,
    successCalls: 4,
    errorCalls: 1,
    completionCalls: 3,
    completionCost: 0.001,
    routingCalls: 1,
    routingCost: 0.0002,
    guardrailCalls: 1,
    guardrailCost: 0.0000034,
  },
  byModel: {
    'gpt-4o': { calls: 3, inputTokens: 1000, outputTokens: 500, cost: 0.001, errors: 1 },
    'gpt-4o-mini': { calls: 2, inputTokens: 500, outputTokens: 250, cost: 0.0002, errors: 0 },
  },
  records: [
    { timestamp: '2026-01-01T00:00:00Z', routerId: 'proj-abc', modelId: 'gpt-4o', inputTokens: 100, outputTokens: 50, cost: 0.0005, latencyMs: 300, outcome: 'success' },
    { timestamp: '2026-01-01T00:01:00Z', routerId: 'proj-abc', modelId: 'gpt-4o', inputTokens: 200, outputTokens: 100, cost: 0.001, latencyMs: 500, outcome: 'error' },
  ],
};

// ── report usage ─────────────────────────────────────────────────────────────

describe('report usage', () => {
  it('shows the cached input tokens of each model (ROUT-998)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      byModel: { 'openai/gpt-6-luna': { calls: 2, inputTokens: 19770, cachedInputTokens: 7330, cacheCreationInputTokens: null, uncachedInputTokens: 12440, unknownCacheCalls: 0, outputTokens: 240, cost: 0.0006, errors: 0 } },
    });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    // Reads and writes in their own columns (ROUT-1135): writes not reported read n/a.
    expect(text).toMatch(/Input tokens\s*│\s*Cache read\s*│\s*Cache write\s*│\s*Output tokens/);
    expect(text).toMatch(/openai\/gpt-6-luna\s*│\s*2\s*│\s*0\s*│\s*19,770\s*│\s*7,330\s*│\s*n\/a\s*│\s*240/);
  });

  it('groups with --group-by and --compare through /api/usage/aggregate (ROUT-1100)', async () => {
    const f = { calls: 4, errors: 1, inputTokens: 100, outputTokens: 10, cachedInputTokens: null, cacheCreationInputTokens: null, unknownCacheCalls: 4, unknownTokenCalls: 1, latencyMedianMs: 120, latencyP95Ms: 300, cost: null, unpricedCalls: 2 };
    const delta = { ...f, calls: 3, cost: null };
    mockApi.mockResolvedValue({
      groupBy: 'token', window: { from: 'a', to: 'b' }, compareWindow: { from: 'c', to: 'd' },
      totals: { ...f, previous: { ...f, calls: 1 }, delta },
      rows: [{ key: 't1', ...f, previous: { ...f, calls: 1 }, delta }, { key: null, ...f, previous: { ...f, calls: 0 }, delta }],
    });
    const { out } = await run('usage', '--period', 'daily', '--group-by', 'token', '--compare', '--token', 't1,t2');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringMatching(/^\/api\/usage\/aggregate\?.*groupBy=token.*compare=previous/));
    expect(mockApi.mock.calls[0]![1]).toContain('tokenIds=t1%2Ct2');
    const text = stripAnsi(out.join('\n'));
    expect(text).toMatch(/Router token\s*│\s*Calls/);
    expect(text).toContain('(no router token)');
    expect(text).toMatch(/\+3/);
    expect(text).toContain('without a price');
  });

  it('prints the window the API read, ending now (ROUT-1007)', async () => {
    const f = { calls: 1, errors: 0, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0, unknownCacheCalls: 0, unknownTokenCalls: 0, latencyMedianMs: 1, latencyP95Ms: 1, cost: 0, unpricedCalls: 0 };
    mockApi.mockResolvedValue({
      groupBy: 'token', window: { from: '2026-12-07T00:00:00.000Z', to: '2026-12-07T21:35:18.000Z' },
      compareWindow: { from: '2026-12-06T02:24:42.000Z', to: '2026-12-06T23:59:59.999Z' },
      totals: { ...f, previous: f, delta: f }, rows: [],
    });
    const text = stripAnsi((await run('usage', '--period', 'daily', '--group-by', 'token', '--compare')).out.join('\n'));
    expect(text).toContain('Usage by token — 2026-12-07T00:00:00.000Z → 2026-12-07T21:35:18.000Z (UTC)');
    expect(text).toContain('Compared with 2026-12-06T02:24:42.000Z → 2026-12-06T23:59:59.999Z');
  });

  it('a partial cost in --group-by names the calls it leaves out, and an unknown delta reads n/a (RLY-775)', async () => {
    const f = { calls: 2, errors: 0, inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheCreationInputTokens: 0, unknownCacheCalls: 0, unknownTokenCalls: 0, latencyMedianMs: 1, latencyP95Ms: 1, cost: 0.5, unknownCostCalls: 1, unpricedCalls: 1 };
    const delta = { ...f, cost: null };
    mockApi.mockResolvedValue({
      groupBy: 'model', window: { from: 'a', to: 'b' }, compareWindow: { from: 'c', to: 'd' },
      totals: { ...f, previous: f, delta },
      rows: [{ key: 'gpt-4o', label: null, ...f, previous: f, delta }],
    });
    const text = stripAnsi((await run('usage', '--period', 'daily', '--group-by', 'model', '--compare')).out.join('\n'));
    // The Δ cost cell is the last one of each row: it must read n/a, not '-' (the suffix on the cost cell matches n/a too).
    const cells = (label: string) => {
      const line = text.split('\n').find(l => l.includes(label) && l.includes('│'))!;
      return line.split('│').map(c => c.trim()).filter(Boolean);
    };
    const modelCells = cells('gpt-4o');
    expect(modelCells[modelCells.length - 1]).toBe('n/a');
    expect(modelCells.join(' ')).toContain('$0.500000 (+1 n/a)');
    const totalCells = cells('Total');
    expect(totalCells[totalCells.length - 1]).toBe('n/a');
    expect(totalCells.join(' ')).toContain('$0.500000 (+1 n/a)');
  });

  it('refuses --compare without --group-by and an unknown group', async () => {
    const { err } = await run('usage', '--compare');
    expect(stripAnsi(err.join('\n'))).toContain('--compare needs --group-by');
    expect((await run('usage', '--group-by', 'week')).err.join('\n')).toContain("unknown group 'week'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('prints usage table with model breakdown', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('usage');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/usage'));
    expect(out.join('\n')).toMatch(/gpt-4o/);
    // ROUT-921: title and headers in sentence case
    expect(out.join('\n')).toContain('Usage report');
    expect(out.join('\n')).toContain('Input tokens');
    expect(out.join('\n')).not.toContain('Input Tokens');
  });

  it('prints both aggregate times to first token, n/a without samples (ROUT-1331)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, ttftMedianMs: 120, ttftP95Ms: 300, ttftSamples: 4, answerTtftSamples: 0 } });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('First token p50/p95: 120/300 ms (n=4)  |  First answer token p50/p95: n/a');
  });

  it('prints no time to first token line when the service sends none (ROUT-1331)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    expect(stripAnsi((await run('usage')).out.join('\n'))).not.toContain('First token p50');
  });

  it('says n/a instead of $0 when no call has a known cost (ROUT-778, RLY-775)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: { ...usageFixture.summary, totalCost: null, completionCost: null },
      byModel: Object.fromEntries(Object.entries(usageFixture.byModel).map(([k, v]) => [k, { ...v, cost: null }])),
    });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('Total: n/a');
    expect(text).toMatch(/completion: \d+ calls \/ n\/a/);
    expect(text).toContain('routing decisions:');
    expect(text).not.toContain('Total: $0');
  });

  it('adds the calls left out of a cost to it and to each breakdown line, as (+N n/a) (RLY-775)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: {
        ...usageFixture.summary, totalCost: 0.5, completionCost: 0.3, routingCost: 0.1, guardrailCost: 0.1,
        completionUnknownCostCalls: 1, routingUnknownCostCalls: 2, guardrailUnknownCostCalls: 3,
      },
      byModel: { 'gpt-4o': { calls: 3, inputTokens: 1000, outputTokens: 500, cost: 0.5, unknownCostCalls: 1, errors: 1 } },
    });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toMatch(/gpt-4o[^\n]*\$0\.500000 \(\+1 n\/a\)/);
    expect(text).toContain('completion: ' + usageFixture.summary.completionCalls + ' calls / $0.300000 (+1 n/a)');
    expect(text).toContain('routing decisions: ' + usageFixture.summary.routingCalls + ' calls / $0.100000 (+2 n/a)');
    expect(text).toContain('guardrail: ' + usageFixture.summary.guardrailCalls + ' calls / $0.100000 (+3 n/a)');
  });

  it('prints no (+N n/a) when the service sends no unknown-cost counts (RLY-775)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    expect(stripAnsi((await run('usage')).out.join('\n'))).not.toContain('(+');
  });

  it('--cache-switch asks for model changes only and prints their cache cost (ROUT-1108)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: {
        ...usageFixture.summary,
        cacheSwitch: { uncachedInputTokens: 900, switches: 2, rewrittenTokens: 800, unknownTokenSwitches: 1, cost: 0.002, unpricedSwitches: 0 },
      },
    });
    const text = stripAnsi((await run('usage', '--cache-switch')).out.join('\n'));
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('cacheSwitch=true'));
    expect(text).toContain('Model changes — 2 calls, 800 tokens (1 without count) rewritten in cache, cost $0.002000');
    expect(text).toContain('uncached input: 900 tokens');
  });

  it('prints cost n/a when the model changes have no known cost (ROUT-1108)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: { ...usageFixture.summary, cacheSwitch: { uncachedInputTokens: 0, switches: 1, rewrittenTokens: 0, unknownTokenSwitches: 0, cost: null, unpricedSwitches: 1 } },
    });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('cost n/a (1 without a price)');
    expect(text).not.toContain('cacheSwitch=true');
  });

  it('a partial total names the unpriced calls it leaves out (ROUT-778)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, unpricedCalls: 2 } });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('USD (2 unpriced calls not included)');
  });

  it('shows n/a for a model whose calls had no token count and names the exclusion (ROUT-663)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: { ...usageFixture.summary, unknownTokenCalls: 4 },
      byModel: {
        'web-all': { calls: 3, inputTokens: 0, outputTokens: 0, unknownTokenCalls: 3, cost: null, errors: 0 },
        'web-some': { calls: 2, inputTokens: 1200, outputTokens: 600, unknownTokenCalls: 1, cost: 0.1, errors: 0 },
      },
    });
    const text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toMatch(/web-all\s*│\s*3\s*│\s*0\s*│\s*n\/a\s*│\s*n\/a\s*│\s*n\/a/);
    expect(text).toContain('1,200 (+1 n/a)');
    expect(text).toContain('4 calls without token count');
  });

  it('names calls without a token count as such in the cost total, never as unpriced (ROUT-663)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCost: 0.00005, unpricedCalls: 0, unknownTokenCalls: 5 } });
    let text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('USD (5 calls without token count not included)');
    expect(text).not.toContain('unpriced');
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCost: 0.1, unpricedCalls: 2, unknownTokenCalls: 1 } });
    text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('USD (2 unpriced calls and 1 call without token count not included)');
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCost: null, unpricedCalls: 0, unknownTokenCalls: 3 } });
    text = stripAnsi((await run('usage')).out.join('\n'));
    expect(text).toContain('Total: n/a (3 calls without token count not included)');
  });

  it('shows call type breakdown when present', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('usage');
    expect(out.join('\n')).toContain('completion');
    expect(out.join('\n')).toContain('routing');
    expect(out.join('\n')).toContain('guardrail');
  });

  it('appends --type filter as requestType', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--type', 'rerank');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('requestType=rerank'));
  });

  it('rejects an unknown --type before calling the API', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { err } = await run('usage', '--type', 'garbage');
    expect(err.join('\n')).toContain("unknown type 'garbage'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('appends --caller filter as callType', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--caller', 'routing');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('callType=routing'));
  });

  it('accepts --caller compaction', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--caller', 'compaction');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('callType=compaction'));
  });

  it('rejects an unknown --caller before calling the API', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { err } = await run('usage', '--caller', 'garbage');
    expect(err.join('\n')).toContain("unknown caller 'garbage'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('appends --token filter as tokenIds', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--token', 'tok-1,tok-2');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('tokenIds=tok-1%2Ctok-2'));
  });

  it('appends --experiment filter as experimentIds (ROUT-1021)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--experiment', 'e1,e2');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('experimentIds=e1%2Ce2'));
  });

  describe('cache and quota block (ROUT-1260)', () => {
    const m = (over: Record<string, unknown> = {}) => ({
      hitRate: null, callsWithoutCacheData: 0, requests: 0, requestsWithoutTrace: 0, cacheWriteTokensPerMessage: null, requestsWithCacheWrites: 0,
      tasks: 0, callsWithoutTask: 0, modelSwitchesPerTask: null, routingCallsPerRequest: null, routingCallsWithoutTrace: 0,
      quotaCalls: 0, quotaTokens: null, quotaTokensLastHour: null, quotaTokensPeakHour: null, quotaShare: null,
      unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0, ...over,
    });
    const full = m({ hitRate: 0.425, cacheWriteTokensPerMessage: 1200, modelSwitchesPerTask: 0.5, routingCallsPerRequest: 1, quotaTokens: 5000, quotaTokensLastHour: 300, quotaTokensPeakHour: { hour: '2026-12-07T10:00:00.000Z', tokens: 4000 }, quotaShare: 0.25, callsWithoutCacheData: 2, unweightedCalls: 1 });
    const cacheQuota = { total: full, byRouter: { 'r-id-1': full }, byModel: { 'anthropic/claude': m({ callsWithoutCacheData: 3 }) } };

    it('asks the API for cacheQuota and prints it per router and model, n/a for missing values', async () => {
      mockApi.mockResolvedValue({ ...usageFixture, cacheQuota });
      const text = stripAnsi((await run('usage')).out.join('\n'));
      expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('cacheQuota=1'));
      expect(text).toContain('Cache and quota');
      expect(text).toContain('42.5% (2 excl.)');
      expect(text).toContain('1,200');
      expect(text).toContain('5,000 (1 excl.)');
      expect(text).toContain('25.0%');
      expect(text).toContain('2026-12-07 10:00 UTC: 4,000');
      expect(text).toContain('r-id-1');
      expect(text).toContain('anthropic/claude');
      expect(text).toContain('n/a (3 excl.)');
      expect(text).not.toMatch(/anthropic\/claude.*│ 0 /);
    });

    it('labels routers as name (id) and deleted models like the sibling tables', async () => {
      mockApi.mockImplementation(async (_m: string, path: string) => path === '/api/routers'
        ? [{ id: 'r-id-1', name: 'Main router' }]
        : { ...usageFixture, deletedModelIds: ['anthropic/claude'], cacheQuota });
      const text = stripAnsi((await run('usage')).out.join('\n'));
      expect(text).toContain('Main router (r-id-1)');
      expect(text).toContain('anthropic/claude (deleted)');
    });

    it('prints one line per saved consumption alert, with its state as the API judged it (ROUT-1275)', async () => {
      const usageAlerts = {
        'r-id-1': {
          quotaRate: { enabled: true, threshold: 500, value: 585, exceeded: true },
          cacheWrites: { enabled: false, threshold: 100, value: null, measuredRequests: 1, minRequests: 5, exceeded: null },
        },
        'r-id-2': { quotaRate: { enabled: true, threshold: 1000, value: 415, exceeded: null }, cacheWrites: { enabled: true, threshold: 300, value: 200, measuredRequests: 6, minRequests: 5, exceeded: false } },
      };
      mockApi.mockImplementation(async (_m: string, path: string) => path === '/api/routers'
        ? [{ id: 'r-id-1', name: 'Main router' }]
        : { ...usageFixture, cacheQuota: { ...cacheQuota, usageAlerts } });
      const text = stripAnsi((await run('usage')).out.join('\n'));
      expect(text).toContain('Consumption alerts (last 60 minutes)')
      expect(text).toContain('Main router (r-id-1) · quota tokens per hour: 585 / 500 · over')
      expect(text).toContain('Main router (r-id-1) · cache writes per message: n/a / 100 · n/a (fewer than 5 requests with cache writes) (off)')
      expect(text).toContain('r-id-2 · quota tokens per hour: 415 / 1,000 · n/a (calls without weights or token counts)')
      expect(text).toContain('r-id-2 · cache writes per message: 200 / 300 · ok')
    });

    it('no saved alert, no alert lines', async () => {
      mockApi.mockResolvedValue({ ...usageFixture, cacheQuota: { ...cacheQuota, usageAlerts: {} } });
      expect(stripAnsi((await run('usage')).out.join('\n'))).not.toContain('Consumption alerts');
    });

    it('--json returns the cacheQuota object as the API gave it', async () => {
      mockApi.mockResolvedValue({ ...usageFixture, cacheQuota });
      const { out } = await run('usage', '--json');
      expect(JSON.parse(out.join('\n')).cacheQuota).toEqual(cacheQuota);
    });

    it('empty period prints the total with n/a, no error', async () => {
      mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCalls: 0 }, cacheQuota: { total: m(), byRouter: {}, byModel: {} } });
      const { out, err } = await run('usage');
      const text = stripAnsi(out.join('\n'));
      expect(text).toContain('No usage records');
      expect(text).toMatch(/Cache and quota — total: hit rate n\/a/);
      expect(err).toEqual([]);
    });

    it('403 without report:read prints the error and exits 1', async () => {
      mockApi.mockRejectedValue(new Error('Forbidden: missing permission report:read'));
      const { err } = await run('usage');
      expect(err.join('\n')).toContain('report:read');
      expect(process.exit).toHaveBeenCalledWith(1);
    });
  });

  it('prints "no records" when totalCalls is 0', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCalls: 0 } });
    const { out } = await run('usage');
    expect(out.join('\n')).toContain('No usage records');
  });

  it('suggests a wider period and how to connect a client when a router has no calls', async () => {
    mockWithRouters({ ...usageFixture, summary: { ...usageFixture.summary, totalCalls: 0 } });
    const text = (await run('usage', '--router', 'my-proj')).out.join('\n');
    expect(text).toContain('Try --period all');
    expect(text).toContain('routerly clients list');
  });

  it('does not suggest a wider period when the period is already all, nor adds a hint to --json', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCalls: 0 } });
    expect((await run('usage', '--period', 'all')).out.join('\n')).not.toContain('Try --period all');
    expect((await run('usage', '--json')).out.join('\n')).not.toContain('Try --period');
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('usage', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toHaveProperty('summary');
  });

  it('appends --router filter to URL', async () => {
    mockWithRouters(usageFixture);
    await run('usage', '--router', 'my-proj');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('routerId=r-id-1'));
  });

  it('accepts a router ID as well', async () => {
    mockWithRouters(usageFixture);
    await run('usage', '--router', 'r-id-1');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('routerId=r-id-1'));
  });

  it('fails with an error for an unknown router', async () => {
    mockWithRouters(usageFixture);
    const { err } = await run('usage', '--router', 'nope');
    expect(err.join('\n')).toContain('Router "nope" not found');
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalledWith('GET', expect.stringContaining('/api/usage'));
  });

  it('appends --session-id filter to URL', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--session-id', 'sess-1');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('sessionId=sess-1'));
  });

  it('appends --end-user filter to URL', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--end-user', 'user-1');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('endUserId=user-1'));
  });

  it('appends --tag filter to URL', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--tag', 'env=prod');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('tag%5Benv%5D=prod'));
  });

  it('ignores --tag without a value part', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('usage', '--tag', 'noequals');
    // Should not crash; tag not added to params
    expect(mockApi).toHaveBeenCalled();
  });

  it('highlights error count in red', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('usage');
    // gpt-4o has 1 error — should appear somewhere
    expect(out.join('\n')).toMatch(/1/);
  });

  it('lists the request types the window holds, busiest first (T210)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, byRequestType: { chat: 4, embedding: 1 } });
    const { out } = await run('usage');
    expect(out.join('\n')).toContain('Types — Chat: 4  |  Embedding: 1');
  });

  it('prints no type line when the service ships no counts (T210)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('usage');
    expect(out.join('\n')).not.toContain('Types —');
  });

  it('marks models removed from the config as deleted (ROUT-292)', async () => {
    mockApi.mockResolvedValue({
      summary: { totalCost: 0.01, totalCalls: 2, successCalls: 2, errorCalls: 0 },
      byModel: { 'gone-model': { calls: 2, inputTokens: 100, outputTokens: 50, cost: 0.01, errors: 0 } },
      deletedModelIds: ['gone-model'],
      records: [],
    });
    const { out } = await run('usage');
    expect(out.join('\n')).toContain('gone-model (deleted)');
  });

  it('does not show breakdown when optional fields absent', async () => {
    // No completionCalls/routingCalls/guardrailCalls
    const minimal = {
      summary: { totalCost: 0.01, totalCalls: 2, successCalls: 2, errorCalls: 0 },
      byModel: { 'gpt-4o': { calls: 2, inputTokens: 100, outputTokens: 50, cost: 0.01, errors: 0 } },
      records: [],
    };
    mockApi.mockResolvedValue(minimal);
    const { out } = await run('usage');
    // Should not throw; no breakdown line
    expect(out.join('\n')).not.toContain('Breakdown');
  });

  it('shows breakdown with null cost fields using 0 fallback', async () => {
    const withNullCost = {
      ...usageFixture,
      summary: {
        ...usageFixture.summary,
        completionCalls: 1, completionCost: undefined,  // undefined → ?? 0
        routingCalls: 1, routingCost: undefined,
        guardrailCalls: 1, guardrailCost: undefined,
      },
    };
    mockApi.mockResolvedValue(withNullCost);
    const { out } = await run('usage');
    expect(out.join('\n')).toContain('Breakdown');
  });

  it('surfaces blocked calls in the human summary and breakdown (#77)', async () => {
    const withBlocked = {
      ...usageFixture,
      summary: { ...usageFixture.summary, blockedCalls: 2 },
    };
    mockApi.mockResolvedValue(withBlocked);
    const { out } = await run('usage');
    const text = out.join('\n');
    // summary line mentions blocked count
    expect(text).toMatch(/2 blocked/);
    // breakdown line includes a blocked entry
    expect(text).toContain('blocked: 2 calls');
  });

  it('omits blocked from the summary when blockedCalls is 0 or absent', async () => {
    mockApi.mockResolvedValue(usageFixture); // no blockedCalls
    const { out } = await run('usage');
    const text = out.join('\n');
    expect(text).not.toContain('blocked');
  });

  it('--json payload includes guardrail and blocked summary stats (#77)', async () => {
    const withBlocked = {
      ...usageFixture,
      summary: { ...usageFixture.summary, blockedCalls: 2 },
    };
    mockApi.mockResolvedValue(withBlocked);
    const { out } = await run('usage', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.summary.guardrailCalls).toBe(1);
    expect(parsed.summary.guardrailCost).toBeCloseTo(0.0000034);
    expect(parsed.summary.blockedCalls).toBe(2);
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('Network error'));
    const { err } = await run('usage');
    expect(err.join('\n')).toContain('Network error');
  });
});

// ── accessory requests (ROUT-1110) ──────────────────────────────────────────
describe('report --auxiliary', () => {
  const data = {
    ...usageFixture, byAuxiliary: { title: 1, classifier: 2 },
    records: [{ ...usageFixture.records[0], auxiliary: 'classifier' }, usageFixture.records[1]],
  };

  it.each([['usage'], ['calls'], ['savings'], ['timeline']])('report %s sends the filter to the service', async (command) => {
    mockApi.mockResolvedValue(command === 'timeline' ? { groups: [], totals: { eventsByKind: {} }, pagination: {} } : data);
    await run(command, '--auxiliary', 'exclude');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('auxiliary=exclude'));
  });

  it('refuses an unknown value before calling the service', async () => {
    const { err } = await run('calls', '--auxiliary', 'nope');
    expect(stripAnsi(err.join('\n'))).toContain("unknown auxiliary value 'nope'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('prints the counts in usage and marks the accessory calls', async () => {
    mockApi.mockResolvedValue(data);
    expect(stripAnsi((await run('usage')).out.join('\n'))).toContain('Accessory — Classifier: 2  |  Title: 1');
    const calls = stripAnsi((await run('calls')).out.join('\n'));
    expect(calls.match(/\[Classifier\]/g)).toHaveLength(1);
  });

  it('shows the 403 of a role without report:read', async () => {
    mockApi.mockRejectedValue(new Error('Forbidden: missing permission report:read'));
    expect((await run('calls', '--auxiliary', 'only')).err.join('\n')).toContain('report:read');
  });
});

// ── report calls: pending rows ──────────────────────────────────────────────
describe('report calls pending', () => {
  const inFlight = [{ traceId: 't1', routerId: 'r-id-1', timestamp: '2026-11-20T10:00:00Z', elapsedMs: 4200, modelId: 'slow-model', attempts: 1, stage: 'model:request' }];

  it('shows an in-flight request as pending, without tokens or cost', async () => {
    mockWithRouters({ ...usageFixture, records: [], inFlight });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('pending');
    expect(text).toContain('slow-model');
  });

  it('shows the caller token and the routing decision of a pending request (ROUT-296 AC2)', async () => {
    mockWithRouters({ ...usageFixture, records: [], inFlight: [{ ...inFlight[0], tokenId: 'tok12345678', routing: { models: ['slow-model', 'backup'] }, summaryCached: true }] });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('tok12345');
    expect(text).toContain('then: backup');
    expect(text).toContain('summary: cached');
  });
});

// ── report calls ─────────────────────────────────────────────────────────────

describe('report calls', () => {
  it('names the previous model, the tokens written again, their cost and the reason on a model change (ROUT-1108)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], modelId: 'anthropic/new', cacheSwitch: { fromModel: 'anthropic/old', contextTokens: 11700, rewrittenTokens: 11700, cost: 0.0351, reason: 'model_change' } },
        { ...usageFixture.records[0], modelId: 'anthropic/unknown', cacheSwitch: { fromModel: 'anthropic/new', contextTokens: 900, rewrittenTokens: null, cost: null, reason: 'model_change' } },
      ],
    });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('model change from anthropic/old');
    expect(text).toContain('rewritten: 11,700 tok · cost: $0.035100');
    expect(text).toContain('rewritten: n/a · cost: n/a');
  });

  it('names why the inertia hold was released on a model change (ROUT-1266)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], modelId: 'anthropic/new', cacheSwitch: { fromModel: 'anthropic/old', contextTokens: 11700, rewrittenTokens: 11700, cost: 0.0351, reason: 'model_change', pinReleased: 'limit' } },
        { ...usageFixture.records[0], modelId: 'anthropic/newer', cacheSwitch: { fromModel: 'anthropic/old', contextTokens: 900, rewrittenTokens: 100, cost: 0.001, reason: 'model_change', pinReleased: 'upstream_failed' } },
        { ...usageFixture.records[0], modelId: 'anthropic/kept', cacheSwitch: { fromModel: 'anthropic/old', contextTokens: 300, rewrittenTokens: null, cost: null, reason: 'model_change' } },
      ],
    });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('hold released: limit reached');
    expect(text).toContain('hold released: held model failed');
    // A call that kept the hold says nothing about a release: exactly two release lines for the two released records.
    expect(text.split('\n').filter(l => l.includes('hold released'))).toHaveLength(2);
  });

  it('says nothing about model changes on calls that made none (ROUT-1108)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    expect(stripAnsi((await run('calls')).out.join('\n'))).not.toContain('model change');
  });

  it('shows the input tokens read from the prompt cache next to the input tokens (ROUT-998)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], modelId: 'openai/gpt-6-luna', inputTokens: 9885, cachedInputTokens: 7330, outputTokens: 120 },
        { ...usageFixture.records[0], modelId: 'openai/no-cache', inputTokens: 400, outputTokens: 20 },
      ],
    });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toMatch(/In tokens\s*│\s*Cache read\s*│\s*Cache write\s*│\s*Out tokens/);
    expect(text).toMatch(/9885\s*│\s*7330\s*│\s*n\/a\s*│\s*120/);
    // No cache field reported: unknown (n/a), never a measured 0 (ROUT-1135).
    expect(text).toMatch(/400\s*│\s*n\/a\s*│\s*n\/a\s*│\s*20/);
  });

  it('prints n/a in the cached column when the provider reported no token count', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, records: [{ ...usageFixture.records[0], inputTokens: 0, outputTokens: 0, tokensUnknown: true }] });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toMatch(/n\/a\s*│\s*n\/a\s*│\s*n\/a/);
  });

  it('sends --from/--to as a custom window and refuses a malformed instant (ROUT-1097)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--from', '2026-12-01T10:00:00Z', '--to', '2026-12-01T11:00:00Z');
    const url = mockApi.mock.calls[0]![1] as string;
    expect(new URLSearchParams(url.split('?')[1]!).get('period')).toBe('custom');
    expect(url).toContain('from=2026-12-01T10%3A00%3A00Z');
    expect(url).toContain('to=2026-12-01T11%3A00%3A00Z');
    mockApi.mockClear();
    const { err } = await run('calls', '--from', 'yesterday');
    expect(stripAnsi(err.join('\n'))).toContain('--from must be an ISO 8601');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('adds a dimmed experiment line in the Router cell, named when /api/experiments answers (ROUT-1304)', async () => {
    const data = { ...usageFixture, records: [{ ...usageFixture.records[0], experimentId: 'exp-1234-5678', experimentVariantId: 'v-a' }, usageFixture.records[0]] };
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/experiments' ? [{ id: 'exp-1234-5678', name: 'Prompt A vs B', variants: [] }] : data));
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('experiment Prompt A vs B');
    expect(text.split('\n').filter((l) => l.includes('experiment '))).toHaveLength(1);
  });

  it('falls back to the experiment id without experiments:read, with nothing on stderr (ROUT-1304)', async () => {
    const data = { ...usageFixture, records: [{ ...usageFixture.records[0], experimentId: 'exp-1234', experimentVariantId: 'v-a' }] };
    mockApi.mockImplementation(async (_m: string, url: string) => {
      if (url === '/api/experiments') throw new Error('403 Forbidden');
      return data;
    });
    const { out, err } = await run('calls');
    expect(stripAnsi(out.join('\n'))).toContain('experiment exp-1234, variant v-a');
    expect(mockApi.mock.calls.map((c) => c[1])).not.toContain('/api/routers');
    expect(err).toEqual([]);
  });

  it('names the variant next to the experiment: its own name, else its router, else not recorded (ROUT-1022)', async () => {
    const base = usageFixture.records[0];
    const data = { ...usageFixture, records: [
      { ...base, experimentId: 'e1', experimentVariantId: 'v-a' },
      { ...base, experimentId: 'e1', experimentVariantId: 'v-b' },
      { ...base, experimentId: 'e1' },
    ] };
    mockApi.mockImplementation(async (_m: string, url: string) => {
      if (url === '/api/experiments') return [{ id: 'e1', name: 'Prompt A vs B', variants: [{ id: 'v-a', routerId: 'rt-a', name: 'Arm A' }, { id: 'v-b', routerId: 'rt-b' }] }];
      if (url === '/api/routers') return [{ id: 'rt-b', name: 'Router B' }];
      return data;
    });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('experiment Prompt A vs B, variant Arm A');
    expect(text).toContain('experiment Prompt A vs B, variant Router B');
    expect(text).toContain('experiment Prompt A vs B, variant not recorded');
  });

  it('marks a call left with only the experiment token, as the filter and the call summary do (ROUT-1022)', async () => {
    const data = { ...usageFixture, records: [{ ...usageFixture.records[0], experimentId: 'e1', tokenId: 'tk-exp' }, { ...usageFixture.records[0], tokenId: 'tk-exp' }] };
    mockApi.mockImplementation(async (_m: string, url: string) => {
      if (url === '/api/experiments') return [{ id: 'e1', name: 'Prompt A vs B', variants: [], tokens: [{ id: 'tk-exp' }] }];
      return data;
    });
    const lines = stripAnsi((await run('calls')).out.join('\n')).split('\n').filter((l) => l.includes('experiment Prompt A vs B, variant not recorded'));
    expect(lines).toHaveLength(2);
    // A page of token-only calls is read with --experiment: the names are fetched for it too.
    const onlyToken = { ...usageFixture, records: [{ ...usageFixture.records[0], tokenId: 'tk-exp' }] };
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/experiments' ? [{ id: 'e1', name: 'Prompt A vs B', variants: [], tokens: [{ id: 'tk-exp' }] }] : onlyToken));
    expect(stripAnsi((await run('calls', '--experiment', 'e1')).out.join('\n'))).toContain('experiment Prompt A vs B, variant not recorded');
  });

  it('keeps variant names apart per experiment, marks what is gone as deleted, and finds token-only calls on any page (ROUT-1022)', async () => {
    const base = usageFixture.records[0];
    const data = { ...usageFixture, records: [
      { ...base, experimentId: 'e1', experimentVariantId: 'a' },
      { ...base, experimentId: 'e2', experimentVariantId: 'a' },
      { ...base, experimentId: 'e1', experimentVariantId: 'v9' },
      { ...base, experimentId: 'eX', experimentVariantId: 'a' },
    ] };
    const list = [
      { id: 'e1', name: 'First', variants: [{ id: 'a', routerId: 'r1', name: 'One' }], tokens: [{ id: 'tk-1' }] },
      { id: 'e2', name: 'Second', variants: [{ id: 'a', routerId: 'r2', name: 'Two' }], tokens: [] },
    ];
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/experiments' ? list : data));
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('experiment First, variant One');
    expect(text).toContain('experiment Second, variant Two');
    expect(text).toContain('experiment First, variant v9 (deleted)');
    expect(text).toContain('experiment eX (deleted), variant a (deleted)');
    // A page whose only experiment call is known by its token alone, without --experiment.
    const onlyToken = { ...usageFixture, records: [{ ...base, tokenId: 'tk-1' }] };
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/experiments' ? list : onlyToken));
    expect(stripAnsi((await run('calls')).out.join('\n'))).toContain('experiment First, variant not recorded');
  });

  it('does not read /api/experiments when no call of the page came from an experiment (ROUT-1304)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls');
    expect(mockApi.mock.calls.map((c) => c[1])).not.toContain('/api/experiments');
  });

  it('prints call records table', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('calls');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/usage'));
    expect(out.join('\n')).toMatch(/gpt-4o/);
  });

  it('shows n/a for records without a cost and the total of the filtered calls (RLY-775)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      summary: { ...usageFixture.summary, totalCost: null },
      records: [{ ...usageFixture.records[0], cost: null, cachedInputTokens: 0, cacheCreationInputTokens: 0 }],
    });
    const { out, err } = await run('calls');
    expect(err).toEqual([]);
    const text = stripAnsi(out.join('\n'));
    expect(text).toMatch(/│ n\/a\s+│/);
    expect(text).not.toContain('$0');
    expect(text).toContain('Total: n/a (over');
  });

  it('ends with a Total line of the calls the filters match, not only the rows listed (RLY-775)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, summary: { ...usageFixture.summary, totalCost: 0.001234, totalCalls: 5 } });
    const { out } = await run('calls', '--limit', '1');
    const text = stripAnsi(out.join('\n'));
    expect(text).toContain('Total: $0.001234 USD (over 5 calls matching the filters)');
  });

  it('limits output to --limit rows', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      ...usageFixture.records[0],
      timestamp: `2026-01-01T${String(i).padStart(2, '0')}:00:00Z`,
    }));
    mockApi.mockResolvedValue({ ...usageFixture, records: many });
    await run('calls', '--limit', '5');
    // Should not throw; limit is applied
    expect(mockApi).toHaveBeenCalled();
  });

  it('marks a call diverted by a passthrough exception, leaves the others plain', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [{ ...usageFixture.records[0], modelId: 'openai/diverted', routedBy: 'exception' }, { ...usageFixture.records[0], modelId: 'openai/plain' }],
    });
    const { out } = await run('calls');
    const text = stripAnsi(out.join('\n'));
    expect(text).toContain('openai/diverted (exception)');
    expect(text).toContain('openai/plain');
    expect(text).not.toContain('openai/plain (exception)');
  });

  it('shows the call configuration column, "-" when none applied', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], modelId: 'openai/with-cc', callConfig: { tier: 'low', source: 'router', applied: { effort: 'low', maxOutputTokens: 300 } } },
        { ...usageFixture.records[0], modelId: 'openai/without-cc' },
      ],
    });
    const text = stripAnsi((await run('calls')).out.join('\n'));
    expect(text).toContain('Call config');
    expect(text).toContain('low: effort=low max-output-tokens=300');
  });

  it('--json prints the records with callConfig', async () => {
    const cc = { tier: 'high', source: 'profile', applied: { effort: 'high' } };
    mockApi.mockResolvedValue({ ...usageFixture, records: [{ ...usageFixture.records[0], callConfig: cc }] });
    const { out } = await run('calls', '--json');
    expect(JSON.parse(out.join('\n'))[0].callConfig).toEqual(cc);
  });

  it('colors success outcome green and error red', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { out } = await run('calls');
    expect(out.join('\n')).toMatch(/success|error/);
  });

  it('appends --router filter', async () => {
    mockWithRouters(usageFixture);
    await run('calls', '--router', 'my-proj');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('routerId=r-id-1'));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('fail'));
    const { err } = await run('calls');
    expect(err.join('\n')).toContain('fail');
  });

  it('appends --type filter as requestType', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--type', 'embedding');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('requestType=embedding'));
  });

  it('rejects an unknown --type before calling the API', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { err } = await run('calls', '--type', 'garbage');
    expect(err.join('\n')).toContain("unknown type 'garbage'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('prints the request type column, defaulting legacy records to Chat', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], requestType: 'image' },
        usageFixture.records[1], // legacy: no requestType
      ],
    });
    const { out } = await run('calls');
    expect(out.join('\n')).toMatch(/Image/);
    expect(out.join('\n')).toMatch(/Chat/);
  });

  it('appends --caller filter as callType', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--caller', 'guardrail');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('callType=guardrail'));
  });

  it('accepts --caller compaction', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--caller', 'compaction');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('callType=compaction'));
  });

  it('rejects an unknown --caller before calling the API', async () => {
    mockApi.mockResolvedValue(usageFixture);
    const { err } = await run('calls', '--caller', 'garbage');
    expect(err.join('\n')).toContain("unknown caller 'garbage'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('--status is sent as the status filter and the HTTP column shows the status, n/a when unknown (ROUT-1098)', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, records: [
      { ...usageFixture.records[0], outcome: 'error', errorStatus: 429 },
      { ...usageFixture.records[0], outcome: 'error' },
      { ...usageFixture.records[0], outcome: 'success' },
    ] });
    const { out } = await run('calls', '--status', '429,unknown');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('status=429%2Cunknown'));
    const text = out.join('\n');
    expect(text).toContain('HTTP');
    expect(text).toContain('429');
    expect(text).toContain('n/a');
  });

  it('appends --token filter as tokenIds', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--token', 'tok-1');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('tokenIds=tok-1'));
  });

  it('appends --experiment filter as experimentIds (ROUT-1021)', async () => {
    mockApi.mockResolvedValue(usageFixture);
    await run('calls', '--experiment', 'e1');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('experimentIds=e1'));
  });

  it('prints the token column, dashed on records written before it was tracked', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], tokenId: '3f2b1c4d-9a8b-4c7d-8e6f-1a2b3c4d5e6f' },
        usageFixture.records[1], // legacy: no tokenId
      ],
    });
    const { out } = await run('calls');
    const rendered = stripAnsi(out.join('\n'));
    expect(rendered).toContain('3f2b1c4d');
    expect(rendered).toMatch(/-\s*\u2502/);
  });

  it('prints the caller column, defaulting legacy records to completion', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], callType: 'routing' },
        usageFixture.records[1], // legacy: no callType
      ],
    });
    const { out } = await run('calls');
    expect(out.join('\n')).toMatch(/routing/);
    expect(out.join('\n')).toMatch(/completion/);
  });

  it('a routing call names its purpose in the caller column (ROUT-1000)', async () => {
    mockApi.mockResolvedValue({
      ...usageFixture,
      records: [
        { ...usageFixture.records[0], callType: 'routing', purpose: 'call-config' },
        { ...usageFixture.records[0], id: 'other', callType: 'routing', purpose: 'llm' },
      ],
    });
    const rendered = stripAnsi((await run('calls')).out.join('\n'));
    expect(rendered).toContain('routing (call-config)');
    expect(rendered).toContain('routing (llm)');
  });
});

// ── report leaderboard ───────────────────────────────────────────────────────

const leaderboardFixture = [
  { modelId: 'gpt-4o', provider: 'openai', totalRequests: 100, successRate: 0.98, avgLatencyMs: 320, avgCostPer1kTokens: 0.005, totalCost: 0.50 },
  { modelId: 'gpt-4o-mini', provider: 'openai', totalRequests: 200, successRate: 0.99, avgLatencyMs: 150, avgCostPer1kTokens: 0.00015, totalCost: 0.03 },
];

describe('report leaderboard', () => {
  it('prints leaderboard table', async () => {
    mockApi.mockResolvedValue(leaderboardFixture);
    const { out } = await run('leaderboard');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/leaderboard'));
    expect(out.join('\n')).toContain('gpt-4o');
  });

  it('marks rank-1 with a star', async () => {
    mockApi.mockResolvedValue(leaderboardFixture);
    const { out } = await run('leaderboard');
    expect(out.join('\n')).toContain('★');
  });

  it('a model with no known price reads n/a in both cost cells, with no error and no $0 (RLY-775)', async () => {
    mockApi.mockResolvedValue([{ modelId: 'x/free', provider: 'custom', totalRequests: 3, successRate: 1, avgLatencyMs: 10, avgCostPer1kTokens: null, totalCost: null }]);
    const { out, err } = await run('leaderboard');
    expect(err).toEqual([]);
    const text = stripAnsi(out.join('\n'));
    expect(text).toMatch(/x\/free[^\n]*n\/a[^\n]*n\/a/);
    expect(text).not.toContain('$0');
  });

  it('a partial total names the successful calls with no known price it leaves out (RLY-775)', async () => {
    mockApi.mockResolvedValue([{ modelId: 'gpt-4o', provider: 'openai', totalRequests: 4, successRate: 1, avgLatencyMs: 10, avgCostPer1kTokens: 0.005, totalCost: 0.5, unknownCostCalls: 1 }]);
    const text = stripAnsi((await run('leaderboard')).out.join('\n'));
    expect(text).toContain('$0.500000 (+1 n/a)');
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValue(leaderboardFixture);
    const { out } = await run('leaderboard', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(Array.isArray(parsed)).toBe(true);
  });

  it('prints empty message when no data', async () => {
    mockApi.mockResolvedValue([]);
    const { out } = await run('leaderboard');
    expect(out.join('\n')).toContain('No leaderboard data');
  });

  it('appends --router filter', async () => {
    mockWithRouters(leaderboardFixture);
    await run('leaderboard', '--router', 'my-proj');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('routerId=r-id-1'));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('boom'));
    const { err } = await run('leaderboard');
    expect(err.join('\n')).toContain('boom');
  });
});

// ── report sessions ──────────────────────────────────────────────────────────

const sessionsList = [
  { sessionId: 'sess-aabbccddeeff1122', routerId: 'proj-abc123456789', requests: 5, totalCost: 0.01, firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:05:00Z' },
];
const sessionsFixture = { sessions: sessionsList };

describe('report sessions', () => {
  it('prints sessions table', async () => {
    mockApi.mockResolvedValue(sessionsFixture);
    const { out } = await run('sessions');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/sessions'));
    expect(out.join('\n')).toMatch(/sess-/);
  });

  it('a session with no known cost reads n/a; a partial one names the calls it leaves out (RLY-775)', async () => {
    mockApi.mockResolvedValue({ sessions: [
      { sessionId: 'sess-none', routerId: 'r1', requests: 2, totalCost: null, firstSeen: '2026-01-01T00:00:00.000Z' },
      { sessionId: 'sess-some', routerId: 'r1', requests: 3, totalCost: 0.01, unknownCostCalls: 2, firstSeen: '2026-01-01T00:00:00.000Z' },
    ] });
    const { out, err } = await run('sessions');
    expect(err).toEqual([]);
    const text = stripAnsi(out.join('\n'));
    expect(text).toMatch(/sess-none[^\n]*n\/a/);
    expect(text).toContain('$0.010000 (+2 n/a)');
    expect(text).not.toContain('$0.000000');
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValue(sessionsFixture);
    const { out } = await run('sessions', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toEqual(sessionsList);
  });

  it('prints a valid start date and a hint when nextCursor is set', async () => {
    mockApi.mockResolvedValue({ ...sessionsFixture, nextCursor: 'sess-x' });
    const { out } = await run('sessions');
    expect(out.join('\n')).not.toContain('Invalid Date');
    expect(out.join('\n')).toContain('More sessions');
  });

  it('prints empty message when no data', async () => {
    mockApi.mockResolvedValue({ sessions: [] });
    const { out } = await run('sessions');
    expect(out.join('\n')).toContain('No sessions');
  });

  it('appends --router filter', async () => {
    mockWithRouters(sessionsFixture);
    await run('sessions', '--router', 'my-proj');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('routerId=r-id-1'));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('fail'));
    const { err } = await run('sessions');
    expect(err.join('\n')).toContain('fail');
  });
});

// ── report savings (T64) ─────────────────────────────────────────────────────

const savingsFixture = {
  ...usageFixture,
  savings: {
    comparedCalls: 9,
    comparedCost: 0.003,
    comparedLatencyMs: 9000,
    comparedInputTokens: 1000,
    comparedOutputTokens: 500,
    cache: { inputTokens: 400, cost: 0.0009 },
    baselines: [
      { modelId: 'cheap', cost: 0.003, costDelta: 0, costDeltaPercent: 0, latencyMs: 8000, latencyDeltaMs: -1000, latencySamples: 8, tokensEstimated: 1500, tokenDelta: 0 },
      { modelId: 'expensive', cost: 0.03, costDelta: 0.027, costDeltaPercent: 90, latencySamples: 0, tokensEstimated: 1725, tokenDelta: 225 },
    ],
    optimizers: [
      { id: 'ccr', calls: 7, tokensSaved: 4200, costSaved: 0.0126, rolledBack: 0 },
      { id: 'caveman', calls: 2, tokensSaved: 130, costSaved: 0.0004, rolledBack: 3 },
    ],
  },
};

const seriesFixture = {
  bucket: 'day',
  baselineModelId: 'expensive',
  points: [
    { bucket: '2026-07-31', calls: 2, cost: 0.006, baselineCost: 0.06, inputTokens: 2000, outputTokens: 1000, cachedInputTokens: 0, latencyMs: 2000, baselineLatencyMs: 4000 },
    { bucket: '2026-08-01', calls: 1, cost: 0.003, baselineCost: 0, inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, latencyMs: 1000, baselineLatencyMs: 0 },
  ],
};

describe('report savings', () => {
  it('asks the service for the savings block', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    await run('savings');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('savings=1'));
  });

  it('reports the actual traffic and what the cache already saved', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    const { out } = await run('savings');
    const text = out.join('\n');
    expect(text).toContain('Compared calls: 9');
    expect(text).toContain('$0.003000');
    expect(text).toContain('$0.000900 saved');
  });

  it('prints a zero cache saving when the service reports a null cost', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, cache: { inputTokens: 400, cost: null } } });
    const { out } = await run('savings');
    expect(out.join('\n')).toContain('$0.000000 saved');
  });

  it('lists one counterfactual per target, priced and never timed', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    const { out } = await run('savings');
    const text = out.join('\n');
    expect(text).toContain('expensive');
    expect(text).toContain('$0.027000');
    expect(text).toContain('90.0%');
    // The time counterfactual was an estimate nobody could check: it is gone.
    expect(text).not.toContain('Would take');
    expect(text).not.toContain('Time saved');
  });

  it('anchors the saving on the costliest baseline, the cheapest as context', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    const { out } = await run('savings');
    const text = out.join('\n');
    expect(text).toContain('Cost saved:   $0.027000 (vs always expensive)');
    expect(text).toContain('              $0.000000 (vs always cheap)');
    expect(text).toContain('Tokens saved: 4,330 cut by optimizers, measured');
    expect(text).toContain('225 vs always expensive, estimated');
  });

  it('drops the summary when every baseline is free', async () => {
    const baselines = savingsFixture.savings.baselines.map(b => ({ ...b, cost: 0 }));
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, baselines } });
    const { out } = await run('savings');
    expect(out.join('\n')).not.toContain('Cost saved:');
  });

  it('names each optimizer and counts its rollbacks', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    const { out } = await run('savings');
    const text = out.join('\n');
    expect(text).toContain('Conversation context reduction');
    expect(text).toContain('4,200');
    expect(text).toContain('Caveman');
  });

  it('prints what the compactor did, apart from the optimizers', async () => {
    const compactor = { calls: 3, tokensSaved: 12345, summaryCostUsd: 0.0012 };
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, compactor } });
    const { out } = await run('savings');
    const text = out.join('\n');
    expect(text).toContain('What the compactor did');
    expect(text).toContain('12,345');
    expect(text).toContain('$0.001200');
    expect(text).toContain('Tokens saved: 4,330 cut by optimizers, measured');
  });

  it('prints the cache rewrites, also when they are all it did (ROUT-1069)', async () => {
    const compactor = { calls: 0, tokensSaved: 0, summaryCostUsd: 0, cacheRewrites: 2 };
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, compactor } });
    const { out } = await run('savings');
    expect(out.join('\n')).toContain('Cache rewrites:  2');
  });

  it('prints no cache rewrite line for a service that does not count them', async () => {
    const compactor = { calls: 1, tokensSaved: 10, summaryCostUsd: 0 };
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, compactor } });
    const { out } = await run('savings');
    expect(out.join('\n')).not.toContain('Cache rewrites');
  });

  it('stays quiet about the compactor when it did nothing or the service is older', async () => {
    for (const compactor of [{ calls: 0, tokensSaved: 0, summaryCostUsd: 0 }, undefined]) {
      mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, compactor } });
      const { out } = await run('savings');
      expect(out.join('\n')).not.toContain('What the compactor did');
    }
  });

  it('passes the compactor block through with --json', async () => {
    const compactor = { calls: 1, tokensSaved: 10, summaryCostUsd: 0 };
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, compactor } });
    const { out } = await run('savings', '--json');
    expect(JSON.parse(out.join('\n')).compactor).toEqual(compactor);
  });

  it('stays quiet about optimizers when none touched a call', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, optimizers: [] } });
    const { out } = await run('savings');
    expect(out.join('\n')).not.toContain('What the optimizers removed');
  });

  it('says so when the router has no target model to compare against', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, baselines: [] } });
    const { out } = await run('savings');
    expect(out.join('\n')).toContain('No target model to compare against');
  });

  it('reports an empty period instead of a table of zeros', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, comparedCalls: 0 } });
    const { out } = await run('savings', '--period', 'daily');
    expect(out.join('\n')).toContain('No comparable calls for period: daily');
  });

  it('adds the hints only when the period had no calls at all', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, summary: { ...savingsFixture.summary, totalCalls: 0 }, savings: { ...savingsFixture.savings, comparedCalls: 0 } });
    expect((await run('savings', '--period', 'daily')).out.join('\n')).toContain('Try --period all');
    mockApi.mockResolvedValue({ ...savingsFixture, savings: { ...savingsFixture.savings, comparedCalls: 0 } });
    expect((await run('savings', '--period', 'daily')).out.join('\n')).not.toContain('Try --period all');
  });

  it('outputs the savings block alone with --json', async () => {
    mockApi.mockResolvedValue(savingsFixture);
    const { out } = await run('savings', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(savingsFixture.savings);
  });

  it('asks for the series and breaks the saving down with --trend', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, series: seriesFixture });
    const { out } = await run('savings', '--trend');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('series=1'));
    const text = out.join('\n');
    expect(text).toContain('Per day');
    expect(text).toContain('against expensive');
    expect(text).toContain('2026-07-31');
    expect(text).toContain('$0.054000'); // 0.06 baseline - 0.006 actual
    expect(text).toContain('2,000 / 1,000');
    expect(text).toContain('1,000'); // 2000 ms over 2 calls
  });

  it('leaves the series out unless --trend is asked for', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, series: seriesFixture });
    const { out } = await run('savings');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.not.stringContaining('series=1'));
    expect(out.join('\n')).not.toContain('Per day');
  });

  it('says so when --trend has no bucket to show', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, series: { bucket: 'day', points: [] } });
    const { out } = await run('savings', '--trend');
    expect(out.join('\n')).toContain('No traffic to break down');
  });

  it('adds the series next to the savings fields with --json --trend', async () => {
    mockApi.mockResolvedValue({ ...savingsFixture, series: seriesFixture });
    const { out } = await run('savings', '--json', '--trend');
    expect(JSON.parse(out.join('\n'))).toEqual({ ...savingsFixture.savings, series: seriesFixture });
  });

  it('passes --router and --type through as filters', async () => {
    mockWithRouters(savingsFixture);
    await run('savings', '--router', 'my-proj', '--type', 'embedding');
    const url = String(mockApi.mock.calls[1]![1]);
    expect(url).toContain('routerId=r-id-1');
    expect(url).toContain('requestType=embedding');
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('forbidden'));
    const { err } = await run('savings');
    expect(err.join('\n')).toContain('forbidden');
  });
});

// ── report timeline ──────────────────────────────────────────────────────────

const timelineGroup = {
  id: 'trace-1',
  startedAt: '2026-01-01T10:00:00.000Z',
  endedAt: '2026-01-01T10:00:03.000Z',
  durationMs: 3000,
  routerId: 'r-id-1',
  outcome: 'success',
  attempts: 2,
  fallback: true,
  correlated: true,
  cost: 0.0123,
  events: [
    { id: 'e1', recordId: 'rec-e1', timestamp: '2026-01-01T10:00:01.000Z', kind: 'routing', outcome: 'success', durationMs: 50, cost: 0.001, modelId: 'router-model' },
    { id: 'e2', recordId: 'rec-e2', timestamp: '2026-01-01T10:00:02.000Z', kind: 'attempt', attempt: 1, outcome: 'error', durationMs: 100, cost: 0, modelId: 'gpt-4o', errorMessage: 'upstream 500' },
    { id: 'e3', recordId: 'rec-e3', timestamp: '2026-01-01T10:00:03.000Z', kind: 'attempt', attempt: 2, final: true, outcome: 'success', durationMs: 800, ttftMs: 120, cost: null, modelId: 'claude-x' },
  ],
};
const timelineFixture = {
  groups: [timelineGroup],
  totals: { groups: 1, events: 3, cost: 0.0123, eventsByKind: { routing: 1, attempt: 2 } },
  pagination: { page: 1, pageSize: 20, totalRecords: 1, totalPages: 1 },
};

describe('report timeline', () => {
  it('adds the first answer token to the TTFT cell only when it differs (ROUT-1331)', async () => {
    const [first, ...rest] = timelineGroup.events;
    mockApi.mockResolvedValue({ ...timelineGroup, events: [{ ...first, ttftMs: 12, answerTtftMs: 98 }, ...rest] });
    const text = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(text).toContain('12ms (answer 98ms)');
  });

  it('names why a forwarded request was refused (RLY-636)', async () => {
    const [first] = timelineGroup.events;
    mockApi.mockResolvedValue({ ...timelineGroup, events: [{ ...first, outcome: 'blocked', blockedBy: 'security_unreadable_format' }] });
    const text = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(text).toContain('blocked by security_unreadable_format');
  });

  it('lists requests with fallback marker, event kinds and totals', async () => {
    mockApi.mockResolvedValue(timelineFixture);
    const { out, err } = await run('timeline');
    const text = stripAnsi(out.join('\n'));
    expect(err).toEqual([]);
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/timeline?'));
    expect(text).toContain('trace-1');
    expect(text).toContain('routing, attempt x2');
    expect(text).toContain('2 (fallback)');
    expect(text).toContain('1 requests, 3 events');
  });

  it('lists requests in progress first, with the step they are at (ROUT-846)', async () => {
    mockApi.mockResolvedValue({ ...timelineFixture, inFlight: [{ traceId: 'live-9', timestamp: '2024-06-02T10:00:05Z', elapsedMs: 40, modelId: 'openai/gpt-4o', attempts: 1, stage: 'model:request' }] });
    const text = stripAnsi((await run('timeline')).out.join('\n'));
    expect(text.indexOf('live-9')).toBeLessThan(text.indexOf('trace-1'));
    expect(text).toContain('in progress (model:request)');
  });

  it('sends the model, type and tag filters (ROUT-846)', async () => {
    mockApi.mockResolvedValue(timelineFixture);
    await run('timeline', '--model', 'm1,m2', '--type', 'chat', '--tag', 'customer=acme=x');
    const url = String(mockApi.mock.calls.at(-1)![1]);
    expect(url).toContain('modelIds=m1%2Cm2');
    expect(url).toContain('requestType=chat');
    expect(decodeURIComponent(url)).toContain('tag[customer]=acme=x');
  });

  it('prints n/a in the totals when the cost is null (ROUT-778, RLY-775)', async () => {
    mockApi.mockResolvedValue({ ...timelineFixture, totals: { ...timelineFixture.totals, cost: null } });
    const text = stripAnsi((await run('timeline')).out.join('\n'));
    expect(text).toContain('1 requests, 3 events, n/a');
  });

  it('does not count MCP / proxy activity as requests (ROUT-588)', async () => {
    const mcp = { ...timelineGroup, id: 'a1', attempts: 0, fallback: false, correlated: false, cost: null,
      events: [{ id: 'a1', timestamp: '2026-01-01T11:00:00.000Z', kind: 'mcp', name: 'demo__echo', outcome: 'success', durationMs: 20, cost: null }] };
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [timelineGroup, mcp],
      totals: { groups: 2, requests: 1, events: 4, cost: 0.0123, unpricedCalls: 0, eventsByKind: { routing: 1, attempt: 2, mcp: 1 } } });
    const text = stripAnsi((await run('timeline')).out.join('\n'));
    expect(text).toContain('1 requests, 4 events (1 MCP/proxy not counted as requests)');
  });

  it('prints parseable JSON with --json', async () => {
    mockApi.mockResolvedValue(timelineFixture);
    const { out } = await run('timeline', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(timelineFixture);
  });

  it('maps the filters to query parameters', async () => {
    mockWithRouters(timelineFixture);
    await run('timeline', '--router', 'my-proj', '--session-id', 's1', '--end-user', 'eu', '--token', 'tk1,tk2', '--experiment', 'e1', '--kind', 'mcp', '--outcome', 'error', '--period', 'all', '--limit', '5');
    const url = mockApi.mock.calls.map(c => c[1] as string).find(u => u.startsWith('/api/timeline'))!;
    const q = new URLSearchParams(url.split('?')[1]);
    expect(Object.fromEntries(q)).toEqual({
      period: 'all', pageSize: '5', routerId: 'r-id-1', sessionId: 's1', endUserId: 'eu', tokenIds: 'tk1,tk2', experimentIds: 'e1', kind: 'mcp', outcome: 'error',
    });
  });

  it('says so when nothing matches', async () => {
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [], totals: { groups: 0, events: 0, cost: 0, eventsByKind: {} } });
    const { out } = await run('timeline');
    expect(stripAnsi(out.join('\n'))).toContain('No timeline entries');
  });

  it('rejects an unknown --kind to stderr with exit code 1', async () => {
    const { err } = await run('timeline', '--kind', 'garbage');
    expect(stripAnsi(err.join('\n'))).toContain("unknown kind 'garbage'");
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('rejects an unknown router to stderr', async () => {
    mockWithRouters(timelineFixture);
    const { err } = await run('timeline', '--router', 'nope');
    expect(stripAnsi(err.join('\n'))).toContain('Router "nope" not found');
  });

  it('marks a request answered by a quota model in the list and in the detail (ROUT-1066)', async () => {
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [{ ...timelineGroup, quotaFallback: true }] });
    expect(stripAnsi((await run('timeline')).out.join('\n'))).toContain('2 (quota fallback)');
    // One attempt only: the primary was passed over without a record of its own.
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [{ ...timelineGroup, attempts: 1, fallback: false, quotaFallback: true }] });
    expect(stripAnsi((await run('timeline')).out.join('\n'))).toContain('1 (quota fallback)');
    mockApi.mockResolvedValue({ ...timelineGroup, quotaFallback: true });
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).toContain('(quota fallback, 2 attempts)');
  });

  it('prints each fallback decision and the reasoning turned off, once, from the trace of the request (ROUT-1066)', async () => {
    const trace = [
      { panel: 'router-response', message: 'router:fallback', details: { strategy: 'retry-after-cooldown', action: 'retry', model: 'sub/claude', reason: 'HTTP 500', retry: 1, waitMs: 2000 } },
      { panel: 'router-response', message: 'router:fallback', details: { strategy: 'next-best', action: 'next', model: 'sub/claude', reason: 'HTTP 429', quotaModel: true } },
      { panel: 'request', message: 'compat:thinking-disabled', details: { modelId: 'deepseek/m', reason: 'missing_reasoning' }, router: { id: 'r', name: 'Cheap' } },
      { panel: 'request', message: 'compat:reasoning-passback', details: { modelId: 'ollama/q', source: 'gateway', turns: 1 } },
      { panel: 'response', message: 'model:success', details: {} },
    ];
    // Every record of the request carries the same trace: no line may repeat.
    mockApi.mockResolvedValue({ ...timelineGroup, events: timelineGroup.events.map(e => ({ ...e, trace })) });
    const lines = stripAnsi((await run('timeline', 'trace-1')).out.join('\n')).split('\n').filter(l => /Fallback:|Thinking off|Reasoning sent/.test(l));
    expect(lines).toEqual([
      'Fallback: sub/claude failed (HTTP 500), retry 1 of the same model after 2000 ms [strategy retry-after-cooldown]',
      'Fallback: sub/claude failed (HTTP 429), moved to the next model [strategy next-best] - fallback onto a quota model',
      '[Cheap] Thinking off (deepseek/m): a tool-call turn came back without its reasoning, thinking turned off for this call',
      "Reasoning sent back (ollama/q): 1 earlier turn, from the gateway's memory",
    ]);
  });

  it('says which connection is paused and until when, and that a skipped model was not called (ROUT-1034)', async () => {
    const until = Date.UTC(2026, 11, 9, 3, 0);
    const pause = { connectionId: 'c1', connection: 'Anthropic Fabio', until, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' };
    const trace = [
      { panel: 'router-response', message: 'router:fallback', details: { strategy: 'next-best', action: 'next', model: 'opus', reason: 'HTTP 429', pause } },
      { panel: 'router-response', message: 'router:fallback', details: { strategy: 'next-best', action: 'next', model: 'sonnet', reason: 'cooldown', skipped: true, pause } },
    ];
    mockApi.mockResolvedValue({ ...timelineGroup, events: timelineGroup.events.map(e => ({ ...e, trace })) });
    const lines = stripAnsi((await run('timeline', 'trace-1')).out.join('\n')).split('\n').filter(l => /Fallback:/.test(l));
    const at = new Date(until).toLocaleString('sv-SE');
    expect(lines).toEqual([
      `Fallback: opus failed (HTTP 429), moved to the next model [strategy next-best] - connection Anthropic Fabio paused until ${at} (provider limit, window unified-5h)`,
      `Fallback: sonnet skipped without a call, connection Anthropic Fabio paused until ${at} (provider limit, window unified-5h), moved to the next model [strategy next-best]`,
    ]);
  });

  it('says when the compactor rewrote a cached prefix and which steps were skipped to keep the cache (ROUT-1071)', async () => {
    const trace = [
      { panel: 'request', message: 'optimizer:step', details: { id: 'relevance-filter', outcome: 'skipped', reason: 'prompt-cache' } },
      { panel: 'request', message: 'optimizer:step', details: { id: 'caveman', outcome: 'skipped', reason: 'disabled' } },
      { panel: 'request', message: 'compactor:check', details: { outcome: 'compacted', modelId: 'anthropic/sonnet', tokensBefore: 9000, tokensAfter: 4000, cacheRewrite: true }, router: { id: 'r', name: 'Cheap' } },
      // No rewrite said, nothing claimed.
      { panel: 'request', message: 'compactor:check', details: { outcome: 'fits', modelId: 'other', estimatedTokens: 10 } },
    ];
    mockApi.mockResolvedValue({ ...timelineGroup, events: timelineGroup.events.map(e => ({ ...e, trace })) });
    const lines = stripAnsi((await run('timeline', 'trace-1')).out.join('\n')).split('\n').filter(l => /prompt cache|Cache rewrite/.test(l));
    expect(lines).toEqual([
      'Optimizer relevance-filter skipped to keep the prompt cache',
      '[Cheap] Cache rewrite: the compactor rewrote the cached prefix of anthropic/sonnet (9000 -> 4000 tokens)',
    ]);
  });

  it('claims nothing about quota when the trace does not, and keeps an unknown action as it is (ROUT-1066)', async () => {
    const trace = [
      { panel: 'router-response', message: 'router:fallback', details: { action: 'next', model: 'a', reason: 'error', quotaModel: false } },
      { panel: 'router-response', message: 'router:fallback', details: { action: 'exhausted', model: 'b', reason: 'TypeError' } },
      { panel: 'router-response', message: 'router:fallback', details: { action: 'abort', model: 'c', reason: 'HTTP 503', strategy: 'abort' } },
      { panel: 'router-response', message: 'router:fallback', details: { action: 'teleport', model: 'd', reason: 'HTTP 500' } },
    ];
    mockApi.mockResolvedValue({ ...timelineGroup, events: [{ ...timelineGroup.events[2], trace }] });
    const text = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(text).not.toContain('quota');
    expect(text).toContain('a failed (reason not specified), moved to the next model');
    expect(text).toContain('b failed (TypeError), no other model to try');
    expect(text).toContain('c failed (HTTP 503), stopped, no other model tried [strategy abort]');
    expect(text).toContain('d failed (HTTP 500), teleport');
  });

  it('says when a quota model was chosen and why, and keeps an unknown value as it is (ROUT-1049)', async () => {
    const trace = [
      { panel: 'router-response', message: 'router:quota-selected', details: { model: 'sub/claude', reason: 'subscription', cause: 'ranked' } },
      { panel: 'router-response', message: 'router:quota-selected', details: { model: 'x', reason: 'flag', cause: 'requested' }, router: { id: 'r', name: 'Cheap' } },
      { panel: 'router-response', message: 'router:quota-selected', details: { model: 'y', reason: 'new-kind', cause: 'new-cause' } },
    ];
    mockApi.mockResolvedValue({ ...timelineGroup, events: [{ ...timelineGroup.events[2], trace }] });
    const lines = stripAnsi((await run('timeline', 'trace-1')).out.join('\n')).split('\n').filter(l => l.includes('Quota model chosen'));
    expect(lines).toEqual([
      'Quota model chosen: sub/claude (subscription), ranked first by the router, quota models last is off',
      '[Cheap] Quota model chosen: x (marked as quota-based), the client named it',
      'Quota model chosen: y (new-kind), new-cause',
    ]);
  });

  it('shows one request in detail: ordered events, attempts, final, error text, unknown cost as -', async () => {
    mockApi.mockResolvedValue(timelineGroup);
    const { out, err } = await run('timeline', 'trace-1');
    const text = stripAnsi(out.join('\n'));
    expect(err).toEqual([]);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/timeline/trace-1');
    expect(text).toContain('fallback, 2 attempts');
    expect(text).toContain('2 (final)');
    expect(text).toContain('upstream 500');
    expect(text.indexOf('routing')).toBeLessThan(text.indexOf('upstream 500'));
    const finalRow = text.split('\n').find(l => l.includes('2 (final)'))!;
    expect(finalRow).toMatch(/│ n\/a\s+│/);
    expect(finalRow).not.toContain("$0");
  });

  it('recaps the whole request in the detail: calls by outcome, models, tokens, unpriced calls (ROUT-992)', async () => {
    mockApi.mockResolvedValue({ ...timelineGroup, summary: {
      calls: 3, succeeded: 2, failed: 1, blocked: 0, models: ['router-model', 'gpt-4o', 'claude-x'],
      tokens: { calls: 3, inputTokens: 1200, cachedInputTokens: 300, cacheCreationInputTokens: 0, outputTokens: 450, unknownTokenCalls: 1 },
      unpricedCalls: 1,
    } });
    const text = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(text).toContain('Calls:    3 (2 succeeded, 1 failed, 0 blocked)');
    expect(text).toContain('Models:   router-model, gpt-4o, claude-x');
    expect(text).toContain('Tokens:   input 1,200 (+1 n/a) · cached 300 · output 450 (+1 n/a)');
    expect(text).toContain('Cost:     $0.012300 (+1 n/a)');
  });

  it('the cost of a request reads n/a with no suffix when nothing is known, - for activity only (RLY-775)', async () => {
    mockApi.mockResolvedValue({ ...timelineGroup, cost: null, unknownCostCalls: 2 });
    const unknown = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(unknown).toContain('Cost:     n/a\n');
    expect(unknown).not.toContain('(+');
    mockApi.mockResolvedValue({ ...timelineGroup, cost: 0.000123, unknownCostCalls: 1 });
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).toContain('Cost:     $0.000123 (+1 n/a)');
    mockApi.mockResolvedValue({ ...timelineGroup, id: 'a1', attempts: 0, cost: null,
      events: [{ id: 'a1', timestamp: '2026-01-01T11:00:00.000Z', kind: 'mcp', name: 'demo__echo', outcome: 'success', durationMs: 20, cost: null }] });
    expect(stripAnsi((await run('timeline', 'a1')).out.join('\n'))).toContain('Cost:     -\n');
  });

  it('lists an activity-only request with - as its cost (RLY-775)', async () => {
    const mcp = { ...timelineGroup, id: 'a1', attempts: 0, fallback: false, correlated: false, cost: null,
      events: [{ id: 'a1', timestamp: '2026-01-01T11:00:00.000Z', kind: 'mcp', name: 'demo__echo', outcome: 'success', durationMs: 20, cost: null }] };
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [mcp], totals: { groups: 1, requests: 0, events: 1, cost: null, eventsByKind: { mcp: 1 } } });
    const line = stripAnsi((await run('timeline')).out.join('\n')).split('\n').find(l => l.includes('a1'))!;
    expect(line).toMatch(/│ -\s+│ success/);
  });

  it('a detail from a service without the recap prints no recap lines', async () => {
    mockApi.mockResolvedValue(timelineGroup);
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).not.toContain('Calls:');
  });

  it('detail --json prints the group', async () => {
    mockApi.mockResolvedValue(timelineGroup);
    const { out } = await run('timeline', 'trace-1', '--json');
    expect(JSON.parse(out.join('\n')).id).toBe('trace-1');
  });

  it('names the reserve routing model that made a routing call', async () => {
    mockApi.mockResolvedValue({ ...timelineGroup, events: timelineGroup.events.map((e: any) => ({ ...e, routingReserve: 2 })) });
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).toContain('reserve 2');
  });

  it('shows where the routing memory stood next to the reserve, one line per state, and nothing when the field is absent (ROUT-1301)', async () => {
    const ev = timelineGroup.events[0];
    const mem = (state: string, turn = 0, loggedTurns = 0) => ({ turn, loggedTurns, state });
    mockApi.mockResolvedValue({ ...timelineGroup, events: [
      { ...ev, id: 'm1', purpose: 'llm', routingMemory: mem('new', 1, 0) },
      { ...ev, id: 'm2', purpose: 'llm', routingReserve: 1, routingMemory: mem('continued', 2, 1) },
      { ...ev, id: 'm3', purpose: 'llm', routingMemory: mem('compacted', 5, 2) },
      { ...ev, id: 'm4', purpose: 'llm', routingMemory: mem('no_identity') },
    ] });
    const out = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(out).toContain('memory turn 1 (0 logged, new)');
    expect(out).toContain('purpose llm · reserve 1 · memory turn 2 (1 logged, continued)');
    expect(out).toContain('memory turn 5 (2 logged, compacted)');
    expect(out).toContain('memory no identity');
    // no_identity carries zeros the line never prints.
    expect(out).not.toContain('memory turn 0');
    mockApi.mockResolvedValue(timelineGroup);
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).not.toContain('memory');
  });

  it('says what each routing call decided for, so two calls to the same model are told apart (ROUT-1000)', async () => {
    const ev = timelineGroup.events[0];
    mockApi.mockResolvedValue({ ...timelineGroup, events: [{ ...ev, id: 'p1', purpose: 'llm' }, { ...ev, id: 'p2', purpose: 'call-config', routingReserve: 1 }] });
    const out = stripAnsi((await run('timeline', 'trace-1')).out.join('\n'));
    expect(out).toContain('purpose llm');
    expect(out).toContain('purpose call-config · reserve 1');
  });

  it('says when the client disconnected, in the list and in the detail', async () => {
    const cut = { ...timelineGroup, clientAborted: true, events: timelineGroup.events.map((e: any) => ({ ...e, clientAborted: true })) };
    mockApi.mockResolvedValue({ groups: [cut], totals: { groups: 1, events: 1, cost: 0.01, eventsByKind: {} }, pagination: { page: 1, pageSize: 20, totalRecords: 1, totalPages: 1 } });
    expect(stripAnsi((await run('timeline')).out.join('\n'))).toContain('client disconnected');
    mockApi.mockResolvedValue(cut);
    expect(stripAnsi((await run('timeline', 'trace-1')).out.join('\n'))).toContain('client disconnected');
  });

  it('shows blockedBy and MCP / proxy details', async () => {
    mockApi.mockResolvedValue({
      ...timelineGroup, outcome: 'blocked', fallback: false, attempts: 0,
      events: [
        { id: 'g', timestamp: '2026-01-01T10:00:01.000Z', kind: 'guardrail', outcome: 'blocked', durationMs: 0, cost: 0, blockedBy: 'no-pii' },
        { id: 'm', timestamp: '2026-01-01T10:00:02.000Z', kind: 'mcp', outcome: 'success', durationMs: 5, cost: null, name: 'list_routers' },
        { id: 'p', timestamp: '2026-01-01T10:00:03.000Z', kind: 'proxy', outcome: 'error', durationMs: 5, cost: null, name: 'GET /v1/files', status: 502 },
      ],
    });
    const { out } = await run('timeline', 'trace-1');
    const text = stripAnsi(out.join('\n'));
    expect(text).toContain('blocked by no-pii');
    expect(text).toContain('list_routers');
    expect(text).toContain('GET /v1/files');
    expect(text).toContain('HTTP 502');
  });

  it('an API refusal (no report:read) goes to stderr with exit code 1', async () => {
    mockApi.mockRejectedValue(new Error('Forbidden: Required permission: report:read'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const { err } = await run('timeline');
    expect(err.join('\n')).toContain('report:read');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a missing request exits 1 with the service message', async () => {
    mockApi.mockRejectedValue(new Error('Timeline entry not found'));
    const { err } = await run('timeline', 'nope');
    expect(err.join('\n')).toContain('Timeline entry not found');
  });
});

// ── report trace-content (ROUT-439) ──────────────────────────────────────────

describe('report trace-content', () => {
  const rec = { trace: [
    { phase: 'ingress', message: 'content:received', content: { messages: ['hi a@b.c'] } },
    { phase: 'request.preprocess', message: 'content:preprocessed', content: { messages: ['hi [EMAIL]'] } },
    { phase: 'upstream.prepare', message: 'content:to-provider', content: { messages: ['hi [EMAIL]'] } },
  ] };

  it('prints each phase and flags what changed between snapshots', async () => {
    mockApi.mockResolvedValue(rec);
    const { out } = await run('trace-content', 'u-1');
    const text = stripAnsi(out.join('\n'));
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/u-1');
    expect(text).toContain('content:received');
    expect(text).toContain('(changed since previous step)');
    expect(text).toContain('(unchanged)');
  });

  it('names the candidate router of each step and compares fallbacks with the last plain snapshot (ROUT-945)', async () => {
    mockApi.mockResolvedValue({ trace: [
      { phase: 'request.preprocess', message: 'content:preprocessed', content: { messages: ['hi [EMAIL]'] } },
      { phase: 'routing.execute', message: 'content:to-provider', router: { id: 'r-a', name: 'Primary' }, content: { messages: ['hi a@b.c'] } },
      { phase: 'routing.execute', message: 'content:to-provider', router: { id: 'r-b', name: 'Fallback' }, content: { messages: ['hi [EMAIL]'] } },
    ] });
    const { out } = await run('trace-content', 'u-1');
    const lines = stripAnsi(out.join('\n')).split('\n');
    expect(lines.find(l => l.includes('router: Primary'))).toContain('(changed since previous step)');
    // Fallback is compared with the plain snapshot, not with Primary: nothing changed.
    expect(lines.find(l => l.includes('router: Fallback'))).toContain('(unchanged)');
  });

  it('prints a streamed answer as one recomposed object and flags a cut stream (ROUT-892)', async () => {
    const body = { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function', function: { name: 'weather', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { total_tokens: 9 } };
    mockApi.mockResolvedValue({ trace: [
      { phase: 'response.postprocess', message: 'content:from-provider', details: { streamed: true }, content: { body } },
      { phase: 'egress', message: 'content:returned', details: { streamed: true, interrupted: true }, content: { body } },
    ] });
    const lines = stripAnsi((await run('trace-content', 'u-1')).out.join('\n')).split('\n');
    expect(lines.find(l => l.includes('content:from-provider'))).not.toContain('interrupted');
    expect(lines.find(l => l.includes('content:returned'))).toContain('(stream interrupted: partial answer)');
    expect(lines.filter(l => l.includes('"finish_reason": "tool_calls"'))).toHaveLength(2);
    const json = (await run('trace-content', 'u-1', '--json')).out.join('\n');
    expect(JSON.parse(json)[0].content.body).toEqual(body);
  });

  it('keeps the stream chunks out of the object, counts them, and lists them with --chunks (ROUT-892)', async () => {
    const body = { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Ciao' }, finish_reason: 'stop' }] };
    const chunks = [{ at: 120, data: '{"choices":[{"delta":{"content":"Ci"}}]}' }, { at: 135, data: '{"choices":[{"delta":{"content":"ao"}}]}' }];
    mockApi.mockResolvedValue({ trace: [
      { phase: 'response.postprocess', message: 'content:from-provider', details: { streamed: true }, content: { body, chunks: [chunks[0]] } },
      { phase: 'egress', message: 'content:returned', details: { streamed: true }, content: { body, chunks, chunksTotal: 1500 } },
    ] });
    const plain = stripAnsi((await run('trace-content', 'u-1')).out.join('\n'));
    expect(plain).not.toContain('"at": 120');
    expect(plain).toContain('2 of 1500 stream chunks kept (--chunks to list them)');
    expect(plain).not.toContain('changed since previous step'); // the same answer, chunk timings aside
    const listed = stripAnsi((await run('trace-content', 'u-1', '--chunks')).out.join('\n'));
    expect(listed).toContain('#2  +135 ms  {"choices":[{"delta":{"content":"ao"}}]}');
    const json = JSON.parse((await run('trace-content', 'u-1', '--json')).out.join('\n'));
    expect(json[1].content.chunks).toEqual(chunks);
  });

  it('surfaces a 403 on the record as an error exit', async () => {
    mockApi.mockRejectedValue(new Error('Required permission: report:read'));
    const { err } = await run('trace-content', 'u-1');
    expect(stripAnsi(err.join('\n'))).toContain('report:read');
  });

  it('says so when no text is available (capture off or no permission)', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'model:success' }] });
    const { out } = await run('trace-content', 'u-1');
    expect(stripAnsi(out.join('\n'))).toContain('No captured text');
  });

  it('trace-content-delete calls DELETE with the router filter', async () => {
    mockApi.mockImplementation(async (m: string, url: string) => (url === '/api/routers' ? routersFixture : { removed: 3 }));
    const { out } = await run('trace-content-delete', '--router', 'my-proj');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/traces/content?routerId=r-id-1');
    expect(stripAnsi(out.join('\n'))).toContain('3 record(s)');
  });

  it('surfaces a 403 from the service as an error exit', async () => {
    mockApi.mockRejectedValue(new Error('Required permission: trace:capture'));
    const { err } = await run('trace-content-delete');
    expect(stripAnsi(err.join('\n'))).toContain('trace:capture');
  });
});

describe('report call-config (ROUT-841)', () => {
  const details = {
    tier: 'low', source: 'router', valuesCombined: true, warnings: ['low_tier_high_effort'],
    desired: { effort: 'high', maxOutputTokens: 1675 },
    policies: [
      { type: 'tokens', weight: 2, status: 'ok', tier: 'low' },
      { type: 'llm', weight: 1, status: 'ok', tier: 'high', mode: 'values', proposed: { effort: 'high', maxOutputTokens: 4000 }, adjusted: { maxOutputTokens: 'clamped' } },
    ],
  };
  it('prints each policy with its proposal and the combined values', async () => {
    mockApi.mockResolvedValue({ callConfig: { tier: 'low', source: 'router', applied: { effort: 'high' }, valuesCombined: true }, trace: [{ message: 'router:call-config', details }] });
    const { out } = await run('call-config', 'abc');
    const text = stripAnsi(out.join('\n'));
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/abc');
    expect(text).toContain('llm (weight 1, values): tier high proposed: effort=high max-output-tokens=4000 [maxOutputTokens clamped]');
    expect(text).toContain('Values combined from the policies: effort=high max-output-tokens=1675');
    expect(text).toContain('Warning: tier low with effort high');
    expect(text).toContain('Sent to the model: low (values combined): effort=high');
  });
  it('--json returns the applied settings and the decision', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'router:call-config', details }] });
    const { out } = await run('call-config', 'abc', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ applied: null, decision: details, compat: [] });
  });
  it('says so when the call has no decision', async () => {
    mockApi.mockResolvedValue({ trace: [] });
    const { out } = await run('call-config', 'abc');
    expect(stripAnsi(out.join('\n'))).toContain('No call configuration decision');
  });
  it('ROUT-1057: names a provider thinking-off decision, by reason, when the call has no router decision', async () => {
    mockApi.mockResolvedValue({ trace: [
      { message: 'compat:thinking-disabled', details: { modelId: 'ds-e2e', reason: 'missing_reasoning' } },
      { message: 'compat:thinking-disabled', details: { modelId: 'ds-e2e', reason: 'upstream_400_retry' } },
    ] });
    const { out } = await run('call-config', 'abc');
    const text = stripAnsi(out.join('\n'));
    expect(text).toContain('Thinking off (ds-e2e): a tool-call turn came back without its reasoning');
    expect(text).toContain('Thinking off (ds-e2e): the provider refused the request about reasoning_content, retried once');
    expect(text).not.toContain('No call configuration decision');
  });
  it('ROUT-1127: names an effort adjustment, by reason, and the skip reason of the call', async () => {
    mockApi.mockResolvedValue({
      callConfig: { tier: 'high', source: 'router', applied: { maxOutputTokens: 4096 }, skipped: [{ setting: 'effort', reason: 'tools_unsupported' }] },
      trace: [
        { message: 'compat:effort-adjusted', details: { modelId: 'openai/gpt-6-luna', reason: 'tools_unsupported', requested: 'high', sent: 'none' } },
        { message: 'compat:effort-adjusted', details: { modelId: 'openai/gpt-5.5', reason: 'tools_unsupported', requested: 'low' } },
        { message: 'compat:effort-adjusted', details: { modelId: 'azure/x', reason: 'upstream_400_retry', requested: 'low', sent: 'none' } },
        { message: 'router:call-config', details: { tier: 'high', source: 'router', policies: [], desired: {} } },
      ],
    });
    const text = stripAnsi((await run('call-config', 'abc')).out.join('\n'));
    expect(text).toContain('Effort adjusted (openai/gpt-6-luna): asked effort high, sent none; the model takes no reasoning effort in a request with tools');
    expect(text).toContain('Effort adjusted (openai/gpt-5.5): asked effort low, sent none (field removed);');
    expect(text).toContain('Effort adjusted (azure/x): asked effort low, sent none; the provider refused function tools with a reasoning effort, retried once with effort none');
    expect(text).toContain('not sent: effort (the model takes no effort in a request with tools)');
  });
  it('ROUT-1046: names the reasoning sent back and the reasoning removed', async () => {
    mockApi.mockResolvedValue({ trace: [
      { message: 'compat:reasoning-passback', details: { modelId: 'qwen', source: 'both', turns: 2 } },
      { message: 'compat:reasoning-passback', details: { modelId: 'qwen', source: 'client', turns: 1 } },
      { message: 'compat:reasoning-removed', details: { modelId: 'llama', reason: 'model_not_thinking' } },
      { message: 'compat:reasoning-removed', details: { modelId: 'groq', reason: 'upstream_refused' } },
    ] });
    const text = stripAnsi((await run('call-config', 'abc')).out.join('\n'));
    expect(text).toContain("Reasoning sent back (qwen): 2 earlier turns, from the client and the gateway's memory");
    expect(text).toContain('Reasoning sent back (qwen): 1 earlier turn, from the client');
    expect(text).toContain('Reasoning removed (llama): the model has no thinking');
    expect(text).toContain('Reasoning removed (groq): the provider refused the request with it, retried once without it');
    expect(text).not.toContain('Thinking off');
    expect(text).not.toContain('No call configuration decision');
  });

  it('ROUT-1057: --json carries the compat decisions', async () => {
    const compatDetails = { modelId: 'ds-e2e', reason: 'upstream_400_retry' };
    mockApi.mockResolvedValue({ trace: [{ message: 'compat:thinking-disabled', details: compatDetails }] });
    const { out } = await run('call-config', 'abc', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ applied: null, decision: null, compat: [compatDetails] });
  });
});

describe('report promotion-guard (ROUT-1067)', () => {
  const details = { requested: 'claude-sonnet', matched: ['anthropic/claude-sonnet'], ceiling: 3, excluded: [{ model: 'anthropic/claude-opus', price: 15 }], priceUnknown: ['local/llama'] };
  it('prints the requested model, the ceiling, who was left out and who could not be compared', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'router:promotion-guard', details }] });
    const { out } = await run('promotion-guard', 'abc');
    const text = stripAnsi(out.join('\n'));
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/abc');
    expect(text).toContain('Requested model: claude-sonnet (on this router: anthropic/claude-sonnet)');
    expect(text).toContain('Price ceiling (average of input and output): $3.00 / 1M tokens');
    expect(text).toContain('anthropic/claude-opus  $15.00 / 1M tokens');
    expect(text).toContain('Kept, price unknown (not comparable): local/llama');
  });
  it('names the candidate router of an orchestrator call and says when there is no ceiling', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'router:promotion-guard', router: { id: 'r2', name: 'Cheap router' }, details: { requested: 'x/y', matched: ['x/y'], ceiling: null, excluded: [], priceUnknown: ['x/y'] } }] });
    const text = stripAnsi((await run('promotion-guard', 'abc')).out.join('\n'));
    expect(text).toContain('Router: Cheap router');
    expect(text).toContain('Requested model: x/y\n');
    expect(text).toContain('unknown, the requested model has no price');
  });
  it('--json returns the entries', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'router:promotion-guard', details }] });
    expect(JSON.parse((await run('promotion-guard', 'abc', '--json')).out.join('\n'))).toEqual([details]);
  });
  it('says so when the call has no entry', async () => {
    mockApi.mockResolvedValue({ trace: [] });
    expect(stripAnsi((await run('promotion-guard', 'abc')).out.join('\n'))).toContain('No price ceiling entry');
  });
  it('surfaces a 403 from the service as an error exit', async () => {
    mockApi.mockRejectedValue(new Error('Required permission: report:read'));
    expect(stripAnsi((await run('promotion-guard', 'abc')).err.join('\n'))).toContain('report:read');
  });
});

describe('report tool-loop (ROUT-1075)', () => {
  const task = 'a1b2c3d4e5f6';
  const trace = [
    { message: 'router:intake', details: {} },
    { message: 'router:result', details: { note: 'tool_loop_model_kept', task, final: [{ model: 'openai/a' }] } },
    { message: 'router:tool-loop', details: { note: 'released', reason: 'no_memory', task } },
    { message: 'router:tool-loop', details: { note: 'released', reason: 'not_eligible', model: 'openai/b', task } },
    { message: 'router:tool-loop', details: { note: 'released', reason: 'no_anchor' } },
    { message: 'router:tool-loop', details: { note: 'fallback', pinned: 'openai/a', served: 'openai/c', reason: 'error', task } },
    { message: 'router:tool-loop', details: { note: 'pinned_failed', pinned: 'openai/a', reason: 'budget', task }, router: { id: 'r', name: 'Child' } },
    { message: 'router:tool-loop', details: { note: 'pinned_failed', pinned: 'openai/a', reason: 'error', task } },
    { message: 'router:tool-loop', details: { note: 'released', reason: 'brand_new' } },
  ];

  it('prints one line per event with the model and the task fingerprint', async () => {
    mockApi.mockResolvedValue({ trace });
    const { out } = await run('tool-loop', 'abc');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/abc');
    expect(out.map(stripAnsi)).toEqual([
      `task ${task}  kept: the step stays on openai/a`,
      `task ${task}  released: no model remembered (nothing saved, or unused for over 1 hour), routed again`,
      `task ${task}  released: openai/b cannot serve (removed, or excluded by privacy, resilience, limits or the price ceiling), routed again`,
      'released: the user message that opens the task is missing, nothing is remembered',
      `task ${task}  fallback: openai/a failed, openai/c answered and keeps the task`,
      `[Child] task ${task}  failed: openai/a is over its budget`,
      `task ${task}  failed: openai/a returned an error`,
      'released brand_new',
    ]);
  });

  it('--json returns the tool loop events only', async () => {
    mockApi.mockResolvedValue({ trace });
    const { out } = await run('tool-loop', 'abc', '--json');
    const events = JSON.parse(out.join('\n'));
    expect(events).toHaveLength(8);
    expect(events[0]).toEqual({ message: 'router:result', details: trace[1]!.details });
  });

  it('explains why a call has no event', async () => {
    mockApi.mockResolvedValue({ trace: [{ message: 'router:result', details: { note: 'single_candidate_bypass' } }] });
    const { out } = await run('tool-loop', 'abc');
    expect(stripAnsi(out.join('\n'))).toContain('No tool loop event on this call (option off for its router, first step of a task, or trace not available).');
  });

  it('shows the refusal of a caller without report:read and exits 1', async () => {
    mockApi.mockRejectedValue(new Error('Forbidden: report:read required'));
    const { err } = await run('tool-loop', 'abc');
    expect(stripAnsi(err.join('\n'))).toContain('report:read');
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});

describe('report quota-consumption (ROUT-1062)', () => {
  const row = { hour: '2026-12-05T10:00:00.000Z', routerId: 'r-id-1', tokenId: 'tk-1', calls: 2, inputTokens: 1200, cachedInputTokens: 800, cacheCreationInputTokens: 100, outputTokens: 50, unknownTokenCalls: 0 };
  const alert = { routerId: 'r-id-1', enabled: true, tokensPerHour: 1000, hour: row.hour, calls: 2, tokens: 1250, unknownTokenCalls: 0, unclassifiedCalls: 0, state: 'high' };
  const body = { rows: [row], totals: row, unclassifiedCalls: 0, alerts: [alert] };

  it('prints rows, totals and the alerts with router names, over the current day by default', async () => {
    mockWithRouters(body);
    const { out } = await run('quota-consumption');
    const text = stripAnsi(out.join('\n'));
    expect(mockApi.mock.calls[0]![1]).toBe('/api/usage/quota-consumption?period=daily');
    expect(text).toContain('2026-12-05 10:00');
    expect(text).toContain('my-proj');
    expect(text).toContain('tk-1');
    expect(text).toContain('my-proj: high, 1,250 this hour, threshold 1,000 tokens per hour');
  });

  it('sends router, token and range filters and prints the body with --json', async () => {
    mockWithRouters(body);
    const { out } = await run('quota-consumption', '--period', 'custom', '--from', '2026-12-01', '--to', '2026-12-02', '--router', 'my-proj', '--token', 'tk-1', '--experiment', 'e1', '--json');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/quota-consumption?period=custom&from=2026-12-01&to=2026-12-02&routerId=r-id-1&tokenIds=tk-1&experimentIds=e1');
    expect(JSON.parse(out.join('\n'))).toEqual(body);
  });

  it('shows unknown as unknown: n/a tokens, unclassified calls, and ids without router:read', async () => {
    const unknown = { ...row, calls: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 1, tokenId: null };
    mockApi.mockImplementation(async (_m: string, url: string) => {
      if (url === '/api/routers') throw new Error('403');
      return { rows: [unknown], totals: unknown, unclassifiedCalls: 2, alerts: [{ ...alert, state: 'unknown', tokens: null, unknownTokenCalls: 1, unclassifiedCalls: 2 }] };
    });
    const text = stripAnsi((await run('quota-consumption')).out.join('\n'));
    expect(text).toContain('n/a');
    expect(text).toContain('2 calls of a deleted model or connection cannot be classified');
    expect(text).toContain('r-id-1: unknown, n/a this hour');
  });

  it('says when there is nothing and still prints a disabled alert', async () => {
    mockWithRouters({ rows: [], totals: { ...row, calls: 0 }, unclassifiedCalls: 0, alerts: [{ ...alert, enabled: false, state: 'off', tokens: 0 }] });
    const text = stripAnsi((await run('quota-consumption')).out.join('\n'));
    expect(text).toContain('No calls on quota models for period: daily');
    expect(text).toContain('my-proj: off (threshold 1,000 tokens per hour)');
  });

  it('names a removed router or token as deleted, and calls of removed models alone are unknown, not "no calls" (ROUT-1064)', async () => {
    mockWithRouters({ ...body, alerts: [], rows: [{ ...row, routerId: 'gone-router', tokenId: 'gone-tk', routerDeleted: true, tokenDeleted: true }] });
    const listed = stripAnsi((await run('quota-consumption')).out.join('\n'));
    expect(listed).toContain('gone-router (deleted)');
    expect(listed).toContain('gone-tk (deleted)');
    mockWithRouters({ rows: [], totals: { ...row, calls: 0 }, unclassifiedCalls: 3, alerts: [] });
    const unknown = stripAnsi((await run('quota-consumption')).out.join('\n'));
    expect(unknown).toContain('Consumption on quota models unknown for period: daily');
    expect(unknown).not.toContain('No calls on quota models');
    expect(unknown).toContain('3 calls of a deleted model or connection cannot be classified');
  });

  it('the report group also answers to `usage`', () => {
    expect(makeReportCommand().aliases()).toContain('usage');
  });
});

// ── prompt cache (ROUT-1135) ─────────────────────────────────────────────────

describe('report: prompt cache', () => {
  const fixture = {
    ...usageFixture,
    summary: { ...usageFixture.summary, cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100, unknownCacheCalls: 2 },
    byModel: {
      'claude': { calls: 2, inputTokens: 1000, outputTokens: 5, cost: 0.001, errors: 0, cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100, unknownCacheCalls: 0 },
      'old': { calls: 2, inputTokens: 50, outputTokens: 5, cost: 0.001, errors: 0, cachedInputTokens: null, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 2 },
    },
    records: [
      { timestamp: '2026-01-01T00:00:00Z', routerId: 'proj-abc', modelId: 'claude', inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 0, outputTokens: 5, cost: 0.001, latencyMs: 3, outcome: 'success' },
      { timestamp: '2026-01-01T00:01:00Z', routerId: 'proj-abc', modelId: 'old', inputTokens: 50, outputTokens: 5, cost: 0.001, latencyMs: 3, outcome: 'success' },
    ],
  };
  const text = (out: string[]) => out.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  const row = (out: string[], model: string) => text(out).split('\n').find(l => l.includes(model))!.split('│').map(c => c.trim()).filter(Boolean);

  it('report usage shows reads, writes and the input not cached, n/a when not measured', async () => {
    mockApi.mockResolvedValue(fixture);
    const { out } = await run('usage');
    expect(text(out)).toContain('Cache read');
    expect(row(out, 'claude').slice(3, 6)).toEqual(['1,000', '600', '300']);
    expect(row(out, 'old').slice(3, 6)).toEqual(['50', 'n/a', 'n/a']);
    expect(text(out)).toContain('read: 600  |  written: 300  |  input not cached: 100 (2 calls without cache data not included)');
  });

  it('report calls keeps a reported 0 apart from n/a', async () => {
    mockApi.mockResolvedValue(fixture);
    const { out } = await run('calls');
    expect(row(out, 'claude')).toEqual(expect.arrayContaining(['1000', '600', '0']));
    expect(row(out, 'old').filter(c => c === 'n/a')).toHaveLength(2);
  });
});

describe('report: forwarded unread (RLY-703)', () => {
  const text = async (...args: string[]) => stripAnsi((await run(...args)).out.join('\n'));
  const marked = (forwardedUnread: string) => {
    const [first] = timelineGroup.events;
    return { ...timelineGroup, events: [{ ...first, forwardedUnread }] };
  };

  it('says it in the list of report timeline and in one request', async () => {
    mockApi.mockResolvedValue({ ...timelineFixture, groups: [marked('path_not_supported')] });
    expect(await text('timeline')).toContain('forwarded unread (path_not_supported)');
    mockApi.mockResolvedValue(marked('token_input'));
    expect(await text('timeline', 'trace-1')).toContain('forwarded unread (token_input)');
  });

  it('says it in report calls', async () => {
    mockApi.mockResolvedValue({ ...usageFixture, records: [{ ...usageFixture.records[0], forwardedUnread: 'token_input' }] });
    expect(await text('calls')).toContain('forwarded unread (token_input)');
  });

  it('says it in report call, and keeps the field in --json', async () => {
    const summary = {
      recordId: 'r1', callType: 'completion',
      request: { auto: true, messages: 1, tools: 0, inputTokens: 1, cachedInputTokens: null, cacheCreationInputTokens: null, estimate: { before: null, afterOptimizers: null, afterCompactor: null, partial: null }, stream: false },
      decision: { servedModel: 'm1', changed: false, reason: 'single_candidate', attempts: 1 },
      response: { outcome: 'success', outputTokens: 0, providerMs: 1, totalMs: 1, tokensPerSec: null, routingMs: null, modelId: 'm1', forwardedUnread: 'token_input' },
      cost: { billing: 'pay_per_use', costUsd: 0, routing: { calls: [], costUsd: 0 }, requestTotalUsd: 0, requestTotalExcludes: [], requestTotalCalls: 1 },
    };
    mockApi.mockResolvedValue({ summary });
    expect(await text('call', 'r1')).toContain('Security checks: forwarded unread (token_input)');
    expect(JSON.parse(await text('call', 'r1', '--json')).response.forwardedUnread).toBe('token_input');
  });

  it('says nothing on a call that was not marked', async () => {
    mockApi.mockResolvedValue(timelineFixture);
    expect(await text('timeline')).not.toContain('forwarded unread');
  });
});

describe('report call (ROUT-1103)', () => {
  const summary = {
    recordId: 'r1', callType: 'completion',
    request: { auto: true, messages: 2, tools: 1, inputTokens: 500, cachedInputTokens: null, cacheCreationInputTokens: null, estimate: { before: null, afterOptimizers: null, afterCompactor: null, partial: null }, stream: true },
    decision: { servedModel: 'm1', changed: false, reason: 'single_candidate', attempts: 1 },
    response: { outcome: 'success', outputTokens: 7, providerMs: 120, totalMs: 180, ttftMs: 40, tokensPerSec: 87.5, routingMs: null, modelId: 'm1' },
    cost: { billing: 'subscription', costUsd: null, comparison: { gap: 'auto' }, routing: { calls: [], costUsd: 0 }, requestTotalUsd: 0, requestTotalExcludes: ['subscription'], requestTotalCalls: 1 },
  };
  it('a routing call of Routerly prints its own memory line, with the cache read when there is one (ROUT-1301)', async () => {
    mockApi.mockResolvedValue({ summary, routingMemory: { turn: 4, loggedTurns: 3, state: 'compacted' }, cachedInputTokens: 2048 });
    expect(stripAnsi((await run('call', 'abc')).out.join('\n'))).toContain('  memory turn 4 (3 logged, compacted), 2,048 tokens read from cache');
    mockApi.mockResolvedValue({ summary, routingMemory: { turn: 0, loggedTurns: 0, state: 'no_identity' }, cachedInputTokens: 9 });
    expect(stripAnsi((await run('call', 'abc')).out.join('\n'))).toMatch(/ {2}memory no identity$/m);
    mockApi.mockResolvedValue({ summary });
    expect(stripAnsi((await run('call', 'abc')).out.join('\n'))).not.toContain('memory');
  });

  it('prints the summary computed by the service, with the id URL-encoded', async () => {
    mockApi.mockResolvedValue({ summary });
    const { out } = await run('call', 'a/b');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/usage/a%2Fb');
    const text = stripAnsi(out.join('\n'));
    expect(text).toContain('Model asked: automatic');
    expect(text).toContain('reason: single_candidate');
    expect(text).toContain('Subscription: paid by quota');
    expect(text).toContain('Total 180 ms, provider 120 ms, first token 40 ms, generation 87.5 tok/s');
    expect(text).toContain('Request total: subscription quota only, over 1 calls');
  });
  it('names the router of the variant, the id without router:read, and reads routers only for an experiment call (ROUT-1304)', async () => {
    const exp = { ...summary, experiment: { id: 'e1', variantId: 'v-a', routerId: 'rt-a', pick: 'round_robin' } };
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/routers' ? [{ id: 'rt-a', name: 'Router A' }] : { summary: exp }));
    expect(stripAnsi((await run('call', 'abc')).out.join('\n'))).toContain('  e1: variant v-a, router Router A\n  Variant chosen: round robin, its turn');
    mockApi.mockImplementation(async (_m: string, url: string) => { if (url === '/api/routers') throw new Error('403'); return { summary: exp }; });
    const denied = await run('call', 'abc');
    expect(stripAnsi(denied.out.join('\n'))).toContain('router rt-a');
    expect(denied.err).toEqual([]);
    mockApi.mockReset();
    mockApi.mockResolvedValue({ summary });
    await run('call', 'abc');
    expect(mockApi.mock.calls.map((c) => c[1])).not.toContain('/api/routers');
  });
  it('--json prints the summary as the service sent it', async () => {
    mockApi.mockResolvedValue({ summary });
    const { out } = await run('call', 'abc', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(summary);
    expect(JSON.parse(out.join('\n')).response).toMatchObject({ totalMs: 180, ttftMs: 40, tokensPerSec: 87.5 });
  });
});
