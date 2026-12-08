import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi, mockSpawn, account } = vi.hoisted(() => ({
  mockApi: vi.fn(),
  mockSpawn: vi.fn(),
  account: {
    alias: 'test',
    serverUrl: 'http://localhost:3000',
    email: 'admin@example.com',
    token: 'jwt-test',
    expiresAt: Date.now() + 3_600_000,
  },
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

vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue(account),
  requireAccount: vi.fn().mockResolvedValue(account),
}));

vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
}));

vi.mock('node:module', () => ({
  createRequire: () => ({ resolve: () => '/fake/@routerly/service/dist/index.js' }),
}));

import { makeMcpCommand } from './mcp.js';

const envToken = process.env['ROUTERLY_MCP_TOKEN'];

beforeEach(() => {
  // The CLI honours this env var; a developer shell that sets it must not
  // silently change what these tests exercise.
  delete process.env['ROUTERLY_MCP_TOKEN'];
});

afterEach(() => {
  vi.clearAllMocks();
  if (envToken === undefined) delete process.env['ROUTERLY_MCP_TOKEN'];
  else process.env['ROUTERLY_MCP_TOKEN'] = envToken;
});

function makeCmd() {
  const cmd = makeMcpCommand();
  cmd.exitOverride();
  return cmd;
}

const toolRows = [
  { name: 'list_models', description: 'List models', scope: 'read', sourceModule: 'catalog.service', permission: 'model:read', access: 'every-token' },
  { name: 'update_router_config', description: 'Change the configuration of one router', scope: 'write', sourceModule: 'config.store', permission: 'router:write', access: 'scoped-token' },
];

const tokenRow = {
  id: 'tok-1',
  name: 'laptop',
  tokenSnippet: 'sk-rt-mcp-abc',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: '2026-02-01T00:00:00.000Z',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

/** Routes the mocked api() by method+path, as the CLI token flow makes 1-3 calls. */
function routeApi(existing: unknown[] = []) {
  mockApi.mockImplementation(async (method: string, path: string) => {
    if (method === 'GET' && path === '/api/me/access-tokens') return existing;
    if (method === 'DELETE') return undefined;
    if (method === 'POST' && path === '/api/me/access-tokens') {
      return { ...tokenRow, id: 'tok-cli', name: 'routerly-cli', token: 'sk-rt-mcp-minted' };
    }
    throw new Error(`unexpected api call: ${method} ${path}`);
  });
}

function captureLog(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
  return lines;
}

// ─── mcp tools ───────────────────────────────────────────────────────────────

describe('mcp tools', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints the caller\'s tools with the permission that gates each one', async () => {
    mockApi.mockResolvedValueOnce(toolRows);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'tools']);
    const out = lines.join('\n');
    expect(out).toContain('list_models');
    expect(out).toContain('update_router_config');
    expect(out).toContain('model:read');
    expect(out).toContain('router:write');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/me/mcp-tools');
  });

  it('outputs valid JSON with --json', async () => {
    mockApi.mockResolvedValueOnce(toolRows);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'tools', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(toolRows);
  });

  it('says which tokens can use each tool', async () => {
    mockApi.mockResolvedValue(toolRows);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['tools'], { from: 'user' });
    const out = log.mock.calls.flat().join('\n');
    expect(out).toContain('scoped only');
    expect(out).toContain('any');
    log.mockRestore();
  });

  it('lists what one token can use, resolving it by name', async () => {
    mockApi.mockImplementation(async (_m: string, path: string) =>
      path === '/api/me/access-tokens' ? [{ ...tokenRow, audience: 'mcp' }] : []);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['tools', '--token-id', 'laptop'], { from: 'user' });
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/me/mcp-tools?tokenId=tok-1');
    expect(log.mock.calls.flat().join('\n')).toContain('this token');
    log.mockRestore();
  });

  it('exits 1 on an unknown token name', async () => {
    mockApi.mockResolvedValue([]);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(makeCmd().parseAsync(['tools', '--token-id', 'nope'], { from: 'user' })).rejects.toThrow('exit');
    expect(error.mock.calls.flat().join('\n')).toContain('"nope" not found');
    exit.mockRestore();
    error.mockRestore();
  });

  it('shows an empty state when the role grants no tool', async () => {
    mockApi.mockResolvedValueOnce([]);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'tools']);
    expect(lines.join('\n')).toContain('No MCP tool is available');
  });

  it('exits 1 on ApiError', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'tools'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });
});

// ─── mcp test ────────────────────────────────────────────────────────────────

describe('mcp test', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('invalid --input fails before any network call', async () => {
    routeApi();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(
      makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models', '--input', '{bad json']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockApi).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('valid JSON'));
    vi.unstubAllGlobals();
  });

  it('mints the CLI token and POSTs a tools/call request, printing the result text', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'gpt-4o\nclaude' }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/me/access-tokens', { name: 'routerly-cli', audience: 'mcp' });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('http://localhost:3000/mcp');
    expect(init.headers.Authorization).toBe('Bearer sk-rt-mcp-minted');
    expect(JSON.parse(init.body)).toEqual({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'list_models', arguments: {} },
    });
    expect(lines.join('\n')).toContain('gpt-4o');
    vi.unstubAllGlobals();
  });

  it('rotates its own token: the previous routerly-cli token is revoked first', async () => {
    routeApi([{ ...tokenRow, id: 'tok-old', name: 'routerly-cli' }, tokenRow]);
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ result: { content: [{ type: 'text', text: 'ok' }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/me/access-tokens/tok-old');
    vi.unstubAllGlobals();
  });

  it('uses ROUTERLY_MCP_TOKEN without touching the token API', async () => {
    routeApi();
    process.env['ROUTERLY_MCP_TOKEN'] = 'sk-rt-mcp-from-env';
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ result: { content: [{ type: 'text', text: 'ok' }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models']);
    expect(fetchSpy.mock.calls[0]![1].headers.Authorization).toBe('Bearer sk-rt-mcp-from-env');
    expect(mockApi).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('uses an explicit --token instead of minting', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ result: { content: [{ type: 'text', text: 'ok' }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models', '--token', 'sk-rt-mcp-explicit']);
    expect(fetchSpy.mock.calls[0]![1].headers.Authorization).toBe('Bearer sk-rt-mcp-explicit');
    expect(mockApi).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('passes parsed --input as the tool arguments', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true, status: 200, json: async () => ({ result: { content: [{ type: 'text', text: 'ok' }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'get_model', '--input', '{"modelId":"x"}']);
    expect(JSON.parse(fetchSpy.mock.calls[0]![1].body).params.arguments).toEqual({ modelId: 'x' });
    vi.unstubAllGlobals();
  });

  it('result.isError -> stderr + exit 1', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ result: { isError: true, content: [{ type: 'text', text: "requires the 'router:write' permission" }] } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'test', 'update_router_config'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('router:write'));
    vi.unstubAllGlobals();
  });

  it('HTTP 401 (string error + message) surfaces the actionable message', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'unauthorized', message: 'MCP token expired.' }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('MCP token expired'));
    vi.unstubAllGlobals();
  });

  it('JSON-RPC protocol error -> stderr + exit 1', async () => {
    routeApi();
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ error: { code: -32601, message: 'Method not found' } }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'test', 'nope'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Method not found'));
    vi.unstubAllGlobals();
  });

  it('outputs the raw result with --json', async () => {
    routeApi();
    const result = { content: [{ type: 'text', text: 'ok' }] };
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ result }) });
    vi.stubGlobal('fetch', fetchSpy);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(result);
    vi.unstubAllGlobals();
  });

  it('exits 1 when the token cannot be minted', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValue(new ApiError(401, 'Session expired'));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'test', 'list_models'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

// ─── mcp serve ───────────────────────────────────────────────────────────────

describe('mcp serve', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('spawns the service with stdio inherited and the minted MCP token in the env', async () => {
    routeApi();
    const child = { on: vi.fn((event: string, cb: () => void) => { if (event === 'exit') cb(); }) };
    mockSpawn.mockReturnValue(child);
    await makeCmd().parseAsync(['node', 'mcp', 'serve']);
    const [bin, args, options] = mockSpawn.mock.calls[0]!;
    expect(bin).toBe('node');
    expect(args).toEqual(['/fake/@routerly/service/dist/index.js']);
    expect(options.stdio).toBe('inherit');
    expect(options.env.ROUTERLY_MCP_STDIO).toBe('1');
    expect(options.env.ROUTERLY_MCP_TOKEN).toBe('sk-rt-mcp-minted');
  });

  it('passes an explicit --token through untouched', async () => {
    routeApi();
    const child = { on: vi.fn((event: string, cb: () => void) => { if (event === 'exit') cb(); }) };
    mockSpawn.mockReturnValue(child);
    await makeCmd().parseAsync(['node', 'mcp', 'serve', '--token', 'sk-rt-mcp-explicit']);
    expect(mockSpawn.mock.calls[0]![2].env.ROUTERLY_MCP_TOKEN).toBe('sk-rt-mcp-explicit');
    expect(mockApi).not.toHaveBeenCalled();
    // A desktop client spawns this with no CLI login of its own.
    const { requireAccount } = await import('../store.js');
    expect(vi.mocked(requireAccount)).not.toHaveBeenCalled();
  });

  it('propagates the child exit code so a failed start is not reported as success', async () => {
    routeApi();
    const child = { on: vi.fn((event: string, cb: (code?: number) => void) => { if (event === 'exit') cb(1); }) };
    mockSpawn.mockReturnValue(child);
    process.exitCode = undefined;
    await makeCmd().parseAsync(['node', 'mcp', 'serve']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it('exits 1 without spawning when the token cannot be minted', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValue(new ApiError(401, 'Session expired'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'serve'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// ─── mcp token ───────────────────────────────────────────────────────────────

describe('mcp token (deprecated alias of "routerly token --for mcp")', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('lists only mcp tokens and warns about the deprecation', async () => {
    mockApi.mockResolvedValueOnce([{ ...tokenRow, audience: 'mcp' }, { ...tokenRow, id: 'a1', name: 'ci', audience: 'api' }]);
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'token', 'list']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/me/access-tokens');
    expect(lines.join('\n')).toContain('laptop');
    expect(lines.join('\n')).not.toContain('ci');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Deprecated'));
  });

  it('creates an mcp token with the new endpoint and revokes with the old verb', async () => {
    mockApi.mockResolvedValueOnce({ ...tokenRow, audience: 'mcp', token: 'sk-rt-mcp-raw' });
    await makeCmd().parseAsync(['node', 'mcp', 'token', 'create', 'laptop']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/me/access-tokens', { name: 'laptop', audience: 'mcp' });
    mockApi.mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'mcp', 'token', 'remove', 'tok-1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/me/access-tokens/tok-1');
  });
});

// ─── mcp connect ─────────────────────────────────────────────────────────────

describe('mcp connect', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('lists the MCP clients when no client is given, without touching the network', async () => {
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect']);
    const out = lines.join('\n');
    for (const id of ['claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'opencode', 'openclaw', 'cursor', 'cline', 'zed']) {
      expect(out, id).toContain(id);
    }
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('prints the http snippet with the placeholder token and never mints one', async () => {
    mockApi.mockResolvedValueOnce({ clients: [{ baseUrl: 'https://routerly.example.com/' }] });
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code']);
    const out = lines.join('\n');
    expect(out).toContain('sk-rt-mcp-YOUR_TOKEN');
    expect(out).toContain('https://routerly.example.com');
    expect(out).toContain('docs/guides/mcp-clients.md');
    // The snippet command must never create a token for the account.
    expect(mockApi.mock.calls.filter(c => String(c[1]).includes('access-tokens'))).toHaveLength(0);
    // A public https address carries no reach warning.
    expect(out).not.toContain('only works on this machine');
    expect(out).not.toContain('tunnel');
  });

  it('stdio prints the local snippet with the local-only warning and no network call', async () => {
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code', '--transport', 'stdio']);
    const out = lines.join('\n');
    expect(out).toContain('routerly mcp serve');
    expect(out).toContain('only works on the machine where Routerly runs');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('--token replaces the placeholder in the snippet', async () => {
    mockApi.mockResolvedValueOnce({ clients: [{ baseUrl: 'https://routerly.example.com' }] });
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code', '--token', 'sk-rt-mcp-given']);
    const out = lines.join('\n');
    expect(out).toContain('sk-rt-mcp-given');
    expect(out).not.toContain('sk-rt-mcp-YOUR_TOKEN');
  });

  it('rejects an invalid --transport before any network call', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code', '--transport', 'carrier-pigeon'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('carrier-pigeon'));
    exitSpy.mockRestore();
  });

  it('errors on an unknown client, listing the supported ones', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'connect', 'teleport'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('claude-code'));
    exitSpy.mockRestore();
  });

  it('errors on a known but non-MCP client, listing the MCP alternatives', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'connect', 'continue'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const err = (console.error as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
    expect(err).toContain('claude-code');
    expect(err).toContain('zed');
    exitSpy.mockRestore();
  });

  it('surfaces a 401 with an actionable message', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('auth login'));
    exitSpy.mockRestore();
  });

  it('reports a network failure as unreachable, with no stack', async () => {
    mockApi.mockRejectedValueOnce(new TypeError('fetch failed'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    const err = (console.error as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
    expect(err).toContain('Routerly is not reachable at http://localhost:3000');
    expect(err).not.toMatch(/\n\s+at /);
    expect(err).not.toContain('TypeError');
    exitSpy.mockRestore();
  });

  it('falls back to the account serverUrl with a warning when the service reports no Public URL', async () => {
    mockApi.mockResolvedValueOnce({ clients: [] });
    const lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code']);
    const out = lines.join('\n');
    expect(out).toContain('http://localhost:3000');
    expect(out).toContain('set the public URL');
  });

  it('warns on private and on insecure addresses', async () => {
    mockApi.mockResolvedValueOnce({ clients: [{ baseUrl: 'http://192.168.1.10:3000' }] });
    let lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code']);
    expect(lines.join('\n')).toContain('tunnel');

    mockApi.mockResolvedValueOnce({ clients: [{ baseUrl: 'http://routerly.example.com' }] });
    lines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-code']);
    expect(lines.join('\n')).toContain('plain http');
  });

  it('claude-desktop gets the PATH hint in both transports', async () => {
    mockApi.mockResolvedValueOnce({ clients: [{ baseUrl: 'https://routerly.example.com' }] });
    const httpLines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-desktop']);
    expect(httpLines.join('\n')).toContain('absolute path');

    const stdioLines = captureLog();
    await makeCmd().parseAsync(['node', 'mcp', 'connect', 'claude-desktop', '--transport', 'stdio']);
    expect(stdioLines.join('\n')).toContain('absolute path');
  });
});
