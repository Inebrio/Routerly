import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error { constructor(public status: number, message: string) { super(message); this.name = 'ApiError'; } },
}));
vi.mock('../store.js', () => ({ getCurrentAccount: vi.fn().mockResolvedValue({ alias: 't', serverUrl: 'http://x', email: 'a@b', token: 'j', expiresAt: Date.now() + 1e6 }) }));

import { makeMcpServerCommand } from './mcp-server.js';
import type { McpServerView } from '@routerly/shared';

afterEach(() => vi.restoreAllMocks());
afterEach(() => mockApi.mockReset());

const run = (...args: string[]) => { const c = makeMcpServerCommand(); c.exitOverride(); return c.parseAsync(args, { from: 'user' }); };
const out = () => { const l: string[] = []; vi.spyOn(console, 'log').mockImplementation((...a) => l.push(a.join(' '))); return l; };

const view: McpServerView = {
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'], allowPrivateNetwork: false,
  tools: { read_file: { enabled: true, scope: 'read' } }, timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  discovered: { at: 'x', tools: [{ name: 'read_file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] },
};

describe('routerly mcp-server', () => {
  it('add sends headers, limit and never prints header values', async () => {
    mockApi.mockResolvedValue(view);
    const lines = out();
    await run('add', 'files', '--url', 'https://mcp.example.com/mcp', '--header', 'Authorization=Bearer abc', '--limit-calls', '10', '--limit-period', 'hourly');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/mcp-servers', expect.objectContaining({
      id: 'files', label: 'files', headers: { Authorization: 'Bearer abc' },
      limits: [{ metric: 'calls', windowType: 'period', period: 'hourly', value: 10 }],
    }));
    expect(lines.join('\n')).not.toContain('abc');
  });

  it('show lists every tool with its state, header names only', async () => {
    mockApi.mockResolvedValue(view);
    const lines = out();
    await run('show', 'files');
    const text = lines.join('\n');
    expect(text).toContain('Authorization');
    expect(text).toContain('read_file');
    expect(text).toContain('delete_file');
  });

  it('update keeps stored headers (null), applies removals and replacements', async () => {
    mockApi.mockResolvedValue({ ...view, headerNames: ['Authorization', 'X-Old'] });
    out();
    await run('update', 'files', '--remove-header', 'X-Old', '--header', 'X-New=1');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-servers/files', { headers: { Authorization: null, 'X-New': '1' } });
  });

  it('tool enable --write sets scope write; undiscovered tool is refused', async () => {
    mockApi.mockResolvedValue(view);
    out();
    await run('tool', 'enable', 'files', 'delete_file', '--write');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-servers/files', { tools: { read_file: { enabled: true, scope: 'read' }, delete_file: { enabled: true, scope: 'write' } } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('tool', 'enable', 'files', 'nope')).rejects.toThrow('exit');
  });

  it('rejects a bad header and a missing change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('add', 'x', '--url', 'https://a.b/mcp', '--header', 'novalue')).rejects.toThrow('exit');
    await expect(run('update', 'x')).rejects.toThrow('exit');
  });
});
