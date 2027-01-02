import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) { super(message); this.status = status; this.name = 'ApiError'; }
  },
}));
vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({ alias: 't', serverUrl: 'http://localhost:3000', email: 'a@b.c', token: 'jwt', expiresAt: Date.now() + 3_600_000 }),
}));

import { makeSpendGroupsCommand, parseGroupLimit, fmtUsed } from './spend-groups.js';
import { ApiError } from '../api.js';

afterEach(() => vi.restoreAllMocks());

const groups = [
  { id: 'g-org', name: 'acme', routerIds: [], parentId: undefined, limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 500 }], usage: [{ metric: 'cost', window: 'monthly', value: 500, current: 120, remaining: 380 }], createdAt: '2026-01-01T00:00:00Z' },
  { id: 'g-team', name: 'team-a', routerIds: ['r1'], parentId: 'g-org', limits: [], usage: [], createdAt: '2026-01-01T00:00:00Z' },
];
const routers = [{ id: 'r1', name: 'api-a' }, { id: 'r2', name: 'api-b' }];

function run(...args: string[]) {
  const cmd = makeSpendGroupsCommand();
  cmd.exitOverride();
  return cmd.parseAsync(args, { from: 'user' });
}
function capture(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
  return lines;
}
function route() {
  mockApi.mockImplementation(async (method: string, path: string) => {
    if (method === 'GET' && path === '/api/spend-groups') return groups;
    if (method === 'GET' && path === '/api/routers') return routers;
    return { id: 'new', name: 'x' };
  });
}

describe('parseGroupLimit', () => {
  it('parses period and rolling limits', () => {
    expect(parseGroupLimit('cost:period:monthly:500')).toEqual([{ metric: 'cost', windowType: 'period', period: 'monthly', value: 500 }]);
    expect(parseGroupLimit('calls:rolling:24:hour:1000')).toEqual([{ metric: 'calls', windowType: 'rolling', rollingAmount: 24, rollingUnit: 'hour', value: 1000 }]);
  });
  it('rejects provider_units, a bad period and a non-positive value', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    expect(() => parseGroupLimit('provider_units:period:daily:5')).toThrow('exit');
    expect(() => parseGroupLimit('cost:period:fortnight:5')).toThrow('exit');
    expect(() => parseGroupLimit('cost:period:daily:0')).toThrow('exit');
  });
});

describe('fmtUsed', () => {
  it('shows cost as money and other metrics as counts', () => {
    expect(fmtUsed('cost', 12.345678)).toBe('$12.3457');
    expect(fmtUsed('cost', 0.1)).toBe('$0.10');
    expect(fmtUsed('cost', 500)).toBe('$500.00');
    expect(fmtUsed('calls', 120)).toBe('120');
    expect(fmtUsed('cost', 0.000046)).toBe('$0.000046');
  });
});

describe('spend-groups command', () => {
  it('list on an empty instance says how to create the first group', async () => {
    mockApi.mockResolvedValue([]);
    const out = capture();
    await run('list');
    expect(out.join('\n')).toContain('routerly spend-groups create --name');
  });

  it('list shows name, parent, routers and usage', async () => {
    route();
    const out = capture();
    await run('list');
    const text = out.join('\n');
    expect(text).toContain('acme');
    expect(text).toContain('team-a');
    expect(text).toContain('$500.00 / monthly: $120.00');
  });

  it('create resolves router and parent names to ids and sends the limits', async () => {
    route();
    capture();
    await run('create', '--name', 'new', '--parent', 'acme', '--router', 'api-a', '--router', 'api-b', '--limit', 'calls:period:daily:100');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/spend-groups', {
      name: 'new', parentId: 'g-org', routerIds: ['r1', 'r2'], limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 100 }],
    });
  });

  it('update by name sends only the given fields; --clear-parent sends null', async () => {
    route();
    capture();
    await run('update', 'team-a', '--clear-parent', '--clear-limits');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/spend-groups/g-team', { parentId: null, limits: [] });
  });

  it('update with no flag and an unknown group both fail', async () => {
    route();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('update', 'team-a')).rejects.toThrow('exit');
    await expect(run('show', 'nope')).rejects.toThrow('exit');
  });

  it('delete resolves the name', async () => {
    route();
    capture();
    await run('delete', 'acme');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/spend-groups/g-org');
  });

  it('show prints routers, children and remaining quota', async () => {
    route();
    const out = capture();
    await run('show', 'acme');
    const text = out.join('\n');
    expect(text).toContain('team-a');
    expect(text).toContain('$120.00 used, $380.00 left');
  });
});

const figures = { calls: 6, errors: 0, inputTokens: 100, outputTokens: 50, unknownTokenCalls: 0, cost: 3, unpricedCalls: 0, subscriptionCalls: 0, subscriptionOnly: false };
const row = (o: object) => ({ ...figures, share: 0.5, ...o });
const limit = (o: object = {}) => ({
  index: 0, kind: 'fixed', metric: 'cost', window: 'monthly', value: 500, current: 300, remaining: 200,
  windowStart: '2026-11-01T00:00:00.000Z', resetsAt: '2026-12-01T00:00:00.000Z', usedFraction: 0.6, calls: 6,
  pace: { status: 'over_pace', elapsedFraction: 0.5, projected: 600, projectedFraction: 1.2, exhaustsAt: '2026-11-26T00:00:00.000Z' }, ...o,
});
const trend = (o: object = {}) => ({
  group: { id: 'g-team', name: 'team-a', path: ['acme', 'team-a'], routerIds: ['r1'], childIds: [] },
  limits: [limit()], selectedLimit: 0,
  window: { since: '2026-11-01T00:00:00.000Z', until: '2026-11-16T00:00:00.000Z' },
  series: null, totals: figures,
  breakdown: {
    byRouter: [row({ key: 'r1', label: 'api-a', share: 0.25 }), row({ key: 'r2', label: 'api-b', share: 0.75, deleted: true })],
    byModel: [row({ key: 'm/1', cost: null, unpricedCalls: 6, share: null }), row({ key: 'm/2', cost: 0, subscriptionCalls: 6, subscriptionOnly: true, unknownTokenCalls: 6, inputTokens: 0, outputTokens: 0 })],
    byToken: [row({ key: null })], byGroup: [row({ key: 'g-team', direct: true })],
  },
  scoped: false, ...o,
});

describe('spend-groups dashboard (ROUT-1396)', () => {
  const configured = [groups[0], { ...groups[1]!, limits: [
    { metric: 'cost', windowType: 'period', period: 'monthly', value: 500 },
    { metric: 'calls', windowType: 'period', period: 'daily', value: 1000 },
  ] }];
  const answer = (body: unknown) => mockApi.mockImplementation(async (_m: string, path: string) => (path === '/api/spend-groups' ? configured : body));
  const text = async (body: unknown, ...args: string[]) => {
    answer(body);
    const out = capture();
    await run('dashboard', 'team-a', ...args);
    return out.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  };

  it('resolves the group by id or name and forwards --limit', async () => {
    answer(trend());
    capture();
    await run('dashboard', 'g-team');
    expect(mockApi).toHaveBeenLastCalledWith('GET', '/api/spend-groups/g-team/dashboard');
    await run('dashboard', 'team-a', '--limit', '1');
    expect(mockApi).toHaveBeenLastCalledWith('GET', '/api/spend-groups/g-team/dashboard?limit=1');
  });

  it('--json prints the API answer unchanged', async () => {
    expect(JSON.parse(await text(trend(), '--json'))).toEqual(trend());
  });

  it('shows the selected limit with money, pace and the other limits', async () => {
    const out = await text(trend({ limits: [limit(), limit({ index: 1, metric: 'calls', value: 1000, current: 6, remaining: 994 })] }));
    for (const s of ['acme > team-a', '$500.00 / monthly', '$300.00 used', '$200.00 left', '60.0%', 'resets', 'over pace', '$600.00', 'estimate', 'runs out', '--limit 1']) expect(out).toContain(s);
  });

  it('rounds the projection of a count limit', async () => {
    const out = await text(trend({ limits: [limit({ metric: 'calls', value: 1000, current: 6, remaining: 994, pace: { status: 'on_track', projected: 12.6, exhaustsAt: null } })] }));
    expect(out).toContain('on track');
    expect(out).toContain('13 at the end of the window');
  });

  it.each([
    ['rolling_window', 'never resets'], ['no_active_session', 'no active session'],
    ['too_little_data', 'too little data'], ['not_measured', 'does not measure'],
  ])('says why the pace is unknown: %s', async (reason, words) => {
    const out = await text(trend({ limits: [limit({ pace: { status: 'unknown', reason, projected: null, exhaustsAt: null } })] }));
    expect(out).toContain(words);
    expect(out).not.toContain('runs out');
  });

  it('lists the breakdowns by share, never a raw or zero cost for what is unpriced or in a subscription', async () => {
    const out = await text(trend({ totals: { ...figures, unpricedCalls: 6, unknownTokenCalls: 2 } }));
    for (const s of ['Router', 'Model', 'Token', 'Sub-group', 'api-b (deleted)', '(no token)', '(own routers)', '75.0%', 'subscription', 'lack of a price: 6 of 6', 'lack of a count: 2 of 6']) expect(out).toContain(s);
    expect(out.indexOf('api-b')).toBeLessThan(out.indexOf('api-a'));
    const modelRows = out.split('\n').filter(l => /m\/[12]/.test(l));
    expect(modelRows).toHaveLength(2);
    for (const l of modelRows) expect(l).not.toContain('$');
  });

  it('an unknown cost reads n/a, a partial one names the calls it leaves out (RLY-775)', async () => {
    const unknown = await text(trend({ totals: { ...figures, cost: null, unknownCostCalls: 6 } }));
    expect(unknown).toContain('cost n/a');
    expect(unknown).not.toContain('(+');
    const partial = await text(trend({ totals: { ...figures, unknownCostCalls: 1 } }));
    expect(partial).toContain('cost $3.00 (+1 n/a)');
  });

  it('explains missing token rows and a restricted view', async () => {
    const out = await text(trend({ scoped: true, breakdown: { byRouter: [], byModel: [], byGroup: [], byTokenRequires: 'report:read' } }));
    expect(out).toContain('need the report:read permission');
    expect(out).toContain('only the routers you can see');
    expect(out).not.toContain('Sub-group');
  });

  it('a group without limits has no pace', async () => {
    const out = await text(trend({ limits: [], selectedLimit: null }));
    expect(out).toContain('limits: none');
    expect(out).not.toContain('pace');
    expect(out).toContain('api-a');
  });

  it('says that nothing is counting, or that there are no calls, instead of zeros', async () => {
    const idle = await text(trend({ window: null, totals: { ...figures, calls: 0, cost: null } }));
    expect(idle).toContain('Nothing is counting in this window.');
    const empty = await text(trend({ totals: { ...figures, calls: 0, cost: null } }));
    expect(empty).toContain('No calls in this window.');
    expect(empty).not.toContain('Router');
  });

  it('shows the required permission on 403 and exits 1', async () => {
    mockApi.mockRejectedValue(new ApiError(403, 'Required permission: spend-groups:read'));
    const err: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('dashboard', 'team-a')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Error: Required permission: spend-groups:read');
  });
});
