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
