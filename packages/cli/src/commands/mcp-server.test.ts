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
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'], 
  tools: { read_file: { enabled: true, scope: 'read' } }, timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  discovered: { at: 'x', tools: [{ name: 'read_file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] },
};

describe('routerly mcp-server', () => {
  it('add sends headers and never prints header values', async () => {
    mockApi.mockResolvedValue(view);
    const lines = out();
    await run('add', 'files', '--url', 'https://mcp.example.com/mcp', '--header', 'Authorization=Bearer abc');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/mcp-servers', expect.objectContaining({
      id: 'files', label: 'files', headers: { Authorization: 'Bearer abc' },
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

  it('add --from-catalog takes URL, label and catalogId from the entry, and asks for required headers', async () => {
    const entry = { id: 'deepwiki', name: 'DeepWiki', url: 'https://mcp.deepwiki.com/mcp', headers: [], tools: { ask_wiki_question: 'read' }, description: { en: '', it: '' }, verified: { at: 'x', how: 'x', toolsSeen: ['a'] } };
    mockApi.mockResolvedValueOnce([entry]).mockResolvedValueOnce(view);
    out();
    await run('add', 'wiki', '--from-catalog', 'deepwiki');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/mcp-servers', expect.objectContaining({ id: 'wiki', label: 'DeepWiki', url: entry.url, catalogId: 'deepwiki' }));
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...entry, headers: [{ name: 'Authorization', required: true, howToGet: { en: '', it: '' } }] }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run('add', 'x', '--from-catalog', 'deepwiki')).rejects.toThrow('exit');
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('a server has no limit and no security profile options; test calls the test endpoint', async () => {
    const c = makeMcpServerCommand();
    for (const cmd of c.commands) expect(cmd.options.map((o) => o.long).filter((o) => /limit|security/.test(o ?? ''))).toEqual([]);
    mockApi.mockResolvedValue({ ok: true, tools: ['read_file'] });
    out();
    await run('test', 'files');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/mcp-servers/files/test');
  });
});

describe('routerly mcp-server oauth', () => {
  const oauthView: McpServerView = { ...view, headerNames: [], auth: { type: 'oauth', clientId: 'c1', hasClientSecret: true }, oauth: { status: 'not_connected' } };

  it('add --oauth sends auth; update keeps the stored secret; --no-oauth turns it off', async () => {
    mockApi.mockResolvedValue(oauthView);
    out();
    await run('add', 'files', '--url', 'https://mcp.example.com/mcp', '--oauth');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/mcp-servers', expect.objectContaining({ auth: { type: 'oauth' } }));
    await run('update', 'files', '--oauth-scope', 'read');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-servers/files', { auth: { type: 'oauth', clientId: 'c1', scope: 'read', clientSecret: null } });
    await run('update', 'files', '--no-oauth');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-servers/files', { auth: null });
    await run('update', 'files', '--label', 'x');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-servers/files', { label: 'x' });
  });

  it('connect prints the address and status uses the dashboard words', async () => {
    mockApi.mockImplementation(async (m: string) => (m === 'POST' ? { authorizationUrl: 'https://as.example.com/authorize?x', redirectUri: 'http://x/cb' } : oauthView));
    const lines = out();
    await run('oauth', 'connect', 'files', '--no-wait');
    await run('oauth', 'status', 'files');
    expect(lines.join('\n')).toContain('https://as.example.com/authorize?x');
    expect(lines.join('\n')).toContain('Not connected');
  });

  it('disconnect --yes deletes the authorization and says when the provider did not confirm', async () => {
    mockApi.mockResolvedValue({ remoteRevoked: false });
    const lines = out();
    await run('oauth', 'disconnect', 'files', '--yes');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/mcp-servers/files/oauth');
    expect(lines.join('\n')).toContain('did not confirm');
  });
});
