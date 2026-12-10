import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string) { super(message); }
  },
}));

import { ApiError } from '../api.js';
import { resolveUserRef, listUsersOrNone, userLabel } from './user-ref.js';

afterEach(() => { vi.restoreAllMocks(); mockApi.mockReset(); });

const users = [{ id: 'u-1', email: 'ann@x.io' }];

describe('user-ref', () => {
  it('looks an email up and takes anything else as the id, without reading users', async () => {
    mockApi.mockResolvedValue(users);
    expect(await resolveUserRef('ann@x.io')).toBe('u-1');
    mockApi.mockClear();
    expect(await resolveUserRef('u-9')).toBe('u-9');
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('exits on an unknown email', async () => {
    mockApi.mockResolvedValue(users);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(resolveUserRef('bob@x.io')).rejects.toThrow('exit');
    expect(String(err.mock.calls[0])).toContain('User "bob@x.io" not found');
  });
  it('degrades to short ids without user:read', async () => {
    mockApi.mockRejectedValue(new ApiError(403, 'no'));
    const list = await listUsersOrNone();
    expect(list).toEqual({ users: [], readable: false });
    expect(userLabel('abcdefghij', list.users)).toContain('(abcdefgh…)');
  });
});
