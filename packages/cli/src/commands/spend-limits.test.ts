import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) { super(message); }
  },
}));

import { ApiError } from '../api.js';
import { makeSpendLimitsCommand } from './spend-limits.js';

const monthly = { metric: 'cost', windowType: 'period', period: 'monthly', value: 50 };
const used = { metric: 'cost', window: 'monthly', value: 50, current: 12, remaining: 38 };
const rows = [
  { origin: 'limit', id: 'l1', userId: 'u-1', userEmail: 'ann@x.io', modelId: 'openai/gpt', modelName: 'GPT', limits: [monthly], usage: [used], orphan: false },
  { origin: 'group', id: 'g1', spendGroupId: 'g1', spendGroupName: 'acme', limits: [monthly], usage: [used], orphan: false },
  { origin: 'model', id: 'm/x', modelId: 'm/x', modelName: 'X', limits: [monthly], usage: [used], orphan: false },
  { origin: 'limit', id: 'l2', userId: 'u-gone', limits: [monthly], usage: [], orphan: true },
];

let out: string[];
let errors: string[];
beforeEach(() => {
  out = []; errors = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
  mockApi.mockImplementation(async (method: string, path: string) => {
    if (path === '/api/users') return [{ id: 'u-1', email: 'ann@x.io' }];
    if (path === '/api/spend-groups') return [{ id: 'g1', name: 'acme' }];
    if (method === 'GET' && path === '/api/spend-limits/l2') return rows[3];
    if (method === 'GET' && path.startsWith('/api/spend-limits/')) return rows[0];
    if (method === 'GET') return rows;
    return { id: 'new' };
  });
});
afterEach(() => { vi.restoreAllMocks(); mockApi.mockReset(); });

function run(...args: string[]) {
  const cmd = makeSpendLimitsCommand();
  cmd.exitOverride();
  return cmd.parseAsync(args, { from: 'user' });
}
const calls = (method: string) => mockApi.mock.calls.filter(c => c[0] === method);

describe('spend-limits command', () => {
  it('list shows the three origins, the consumption and the orphan', async () => {
    await run('list', '--all');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/spend-limits?view=all');
    const table = out.join('\n');
    for (const s of ['limit', 'group', 'model', 'ann@x.io', 'GPT', 'acme', '$12.00', 'u-gone', '(deleted)']) expect(table).toContain(s);
  });
  it('list passes the filters, resolving email and group name', async () => {
    await run('list', '--user', 'ann@x.io', '--model', 'openai/gpt', '--group', 'acme', '--json');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/spend-limits?userId=u-1&modelId=openai%2Fgpt&spendGroupId=g1');
    expect(JSON.parse(out.join('\n'))).toHaveLength(4);
  });
  it('list on an empty instance says how to add the first limit', async () => {
    mockApi.mockResolvedValue([]);
    await run('list');
    expect(out.join('\n')).toContain('spend-limits add');
  });
  it('show prints used, left, and warns on an orphan', async () => {
    await run('show', 'l1');
    expect(out.join('\n')).toContain('$38.00 left');
    await run('show', 'l2');
    expect(out.join('\n')).toContain('no longer exists');
  });
  it('add posts the exact body; an id is not looked up', async () => {
    await run('add', '--user', 'u-7', '--model', 'openai/gpt', '--group', 'acme', '--limit', 'cost:period:monthly:50', '--limit', 'calls:rolling:1:day:9');
    expect(calls('POST')[0]).toEqual(['POST', '/api/spend-limits', {
      userId: 'u-7', modelId: 'openai/gpt', spendGroupId: 'g1',
      limits: [monthly, { metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'day', value: 9 }],
    }]);
    expect(mockApi).not.toHaveBeenCalledWith('GET', '/api/users');
  });
  it('add rejects provider_units', async () => {
    await expect(run('add', '--user', 'u', '--limit', 'provider_units:period:daily:5')).rejects.toThrow('exit 1');
  });
  it('edit patches only the given flags, null for --clear-*', async () => {
    await run('edit', 'l1', '--user', 'ann@x.io', '--clear-model', '--clear-group');
    expect(calls('PATCH')[0]).toEqual(['PATCH', '/api/spend-limits/l1', { userId: 'u-1', modelId: null, spendGroupId: null }]);
  });
  it('edit rejects opposite flags and an empty change', async () => {
    for (const args of [['--user', 'u', '--clear-user'], ['--model', 'm', '--clear-model'], ['--group', 'acme', '--clear-group'], []]) {
      await expect(run('edit', 'l1', ...args)).rejects.toThrow('exit 1');
    }
    expect(calls('PATCH')).toHaveLength(0);
  });
  it('remove deletes by id', async () => {
    await run('remove', 'l1');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/spend-limits/l1');
  });
  it.each([
    [403, 'Required permission: spend-groups:manage'],
    [409, 'A limit on this user, model and group already exists'],
    [422, 'A model alone is a model limit'],
  ])('shows the %i message of the contract and exits 1', async (status, message) => {
    mockApi.mockRejectedValue(new ApiError(status, message));
    await expect(run('add', '--user', 'u', '--limit', 'cost:period:daily:1')).rejects.toThrow('exit 1');
    await expect(run('list')).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain(`Error: ${message}`);
  });
});
