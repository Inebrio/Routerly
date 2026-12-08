import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));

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

import { makeTokenCommand } from './token.js';

afterEach(() => vi.clearAllMocks());

function makeCmd() {
  const cmd = makeTokenCommand();
  cmd.exitOverride();
  return cmd;
}

function captureLog(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  return lines;
}

const row = {
  id: 'tok-1',
  name: 'ci',
  audience: 'api',
  tokenSnippet: 'sk-rt-api-abc',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z',
  permissions: ['model:read'],
};
const mcpRow = { id: 'tok-2', name: 'laptop', audience: 'mcp', tokenSnippet: 'sk-rt-mcp-abc', createdAt: '2026-01-01T00:00:00.000Z' };

const exitThrows = () => vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('token list', () => {
  it('shows api tokens by default, with scope; --for mcp and --all change the filter', async () => {
    mockApi.mockResolvedValue([row, mcpRow]);
    let lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/me/access-tokens');
    expect(lines.join('\n')).toContain('model:read');
    expect(lines.join('\n')).not.toContain('laptop');
    lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list', '--for', 'mcp']);
    expect(lines.join('\n')).toContain('laptop');
    expect(lines.join('\n')).toContain('all yours');
    lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list', '--all']);
    expect(lines.join('\n')).toContain('ci');
    expect(lines.join('\n')).toContain('laptop');
  });

  it('says an unscoped mcp token only reads, and what it keeps from before the upgrade', async () => {
    mockApi.mockResolvedValueOnce([mcpRow, { ...mcpRow, id: 'tok-3', name: 'old', legacyWriteTools: ['create_router_token'] }]);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list', '--for', 'mcp']);
    expect(lines.join('\n')).toContain('all yours, read tools only');
    expect(lines.join('\n')).toContain('(+ create_router_token kept)');
  });

  it('marks tokens close to expiry with text, not only color', async () => {
    mockApi.mockResolvedValueOnce([{ ...row, expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }]);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list']);
    expect(lines.join('\n')).toMatch(/expires in [23]d/);
  });

  it('prints rows as JSON, and hints how to create when empty', async () => {
    mockApi.mockResolvedValueOnce([row]);
    let lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual([row]);
    mockApi.mockResolvedValueOnce([]);
    lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'list']);
    expect(lines.join('\n')).toContain('routerly token create');
  });
});

describe('token create', () => {
  it('sends audience, scope list and an expiry derived from --days; reveals the value once', async () => {
    mockApi.mockResolvedValueOnce({ ...row, token: 'sk-rt-api-raw' });
    const lines = captureLog();
    const before = Date.now();
    await makeCmd().parseAsync(['node', 'token', 'create', 'ci', '--scope', 'model:read, router:read', '--days', '30']);
    const [method, path, body] = mockApi.mock.calls[0]!;
    expect([method, path]).toEqual(['POST', '/api/me/access-tokens']);
    expect(body).toMatchObject({ name: 'ci', audience: 'api', permissions: ['model:read', 'router:read'] });
    const delta = new Date(body.expiresAt).getTime() - before;
    expect(delta).toBeGreaterThan(29.9 * 86_400_000);
    expect(delta).toBeLessThan(30.1 * 86_400_000);
    expect(lines.join('\n')).toContain('sk-rt-api-raw');
    expect(lines.join('\n')).toContain('shown only once');
  });

  it('resolves --scope read-only against the permissions of the caller', async () => {
    mockApi.mockResolvedValueOnce({ permissions: ['model:read', 'model:write', 'router:read'] });
    mockApi.mockResolvedValueOnce({ ...row, token: 'sk-rt-api-raw' });
    captureLog();
    await makeCmd().parseAsync(['node', 'token', 'create', 'ci', '--scope', 'read-only']);
    expect(mockApi.mock.calls[0]).toEqual(['GET', '/api/me']);
    expect(mockApi.mock.calls[1]![2].permissions).toEqual(['model:read', 'router:read']);
  });

  it('creates an mcp token without scope or expiry, or with --expires', async () => {
    mockApi.mockResolvedValue({ ...mcpRow, token: 'sk-rt-mcp-raw' });
    captureLog();
    await makeCmd().parseAsync(['node', 'token', 'create', 'laptop', '--for', 'mcp']);
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/me/access-tokens', { name: 'laptop', audience: 'mcp' });
    await makeCmd().parseAsync(['node', 'token', 'create', 'laptop', '--for', 'mcp', '--expires', '2027-01-01']);
    expect(mockApi.mock.calls.at(-1)![2].expiresAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it.each([
    ['--days out of range', ['--scope', 'model:read', '--days', '400']],
    ['--days with --expires', ['--scope', 'model:read', '--days', '3', '--expires', '2027-01-01']],
    ['unparseable --expires', ['--scope', 'model:read', '--expires', 'someday']],
    ['past --expires', ['--scope', 'model:read', '--expires', '2020-01-01']],
    ['api token without --scope', []],
    ['unknown --for', ['--for', 'x', '--scope', 'model:read']],
  ])('rejects %s before calling the API', async (_n, args) => {
    const exitSpy = exitThrows();
    await expect(makeCmd().parseAsync(['node', 'token', 'create', 'ci', ...args])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });
});

describe('token revoke', () => {
  it('deletes the token (also under the old verb "remove")', async () => {
    mockApi.mockResolvedValue(undefined);
    captureLog();
    await makeCmd().parseAsync(['node', 'token', 'revoke', 'tok-1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/me/access-tokens/tok-1');
    await makeCmd().parseAsync(['node', 'token', 'remove', 'tok-2']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/me/access-tokens/tok-2');
  });

  it('exits 1 on 404', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(404, 'nf'));
    const exitSpy = exitThrows();
    await expect(makeCmd().parseAsync(['node', 'token', 'revoke', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
  });
});

describe('token create --for mcp suggestion', () => {
  it('suggests routerly mcp connect after creating an mcp token', async () => {
    mockApi.mockResolvedValueOnce({ ...mcpRow, token: 'sk-rt-mcp-raw' });
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'create', 'laptop', '--for', 'mcp']);
    expect(lines.join('\n')).toContain('routerly mcp connect');
  });

  it('does not suggest it for an api token', async () => {
    mockApi.mockResolvedValueOnce({ permissions: ['model:read'] });
    mockApi.mockResolvedValueOnce({ ...row, token: 'sk-rt-api-raw' });
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'token', 'create', 'ci', '--scope', 'read-only']);
    expect(lines.join('\n')).not.toContain('routerly mcp connect');
  });
});
