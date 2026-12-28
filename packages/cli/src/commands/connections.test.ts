import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { makeConnectionsCommand } from './connections.js';

vi.mock('../api.js', () => ({
  api: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    code: string | undefined;
    constructor(status: number, message: string, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
      this.name = 'ApiError';
    }
  },
}));

import { api, ApiError } from '../api.js';

const mockApi = vi.mocked(api);

/** Path-aware mock: GET /api/connections (id/label resolution) returns `list`; any other call runs `rest`. */
function mockWithList(list: unknown, rest: (method: string, path: string) => unknown) {
  mockApi.mockImplementation((async (method: string, path: string) =>
    method === 'GET' && path === '/api/connections' ? list : rest(method, path)) as never);
}

afterEach(() => { vi.clearAllMocks(); mockApi.mockReset(); });

// ── list ──────────────────────────────────────────────────────────────────────

describe('connections list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('lists connections as json', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', providerId: 'openai', label: 'Main', enabled: true }]);
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'list', '--json']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/connections?quota=1');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"c1"'));
  });

  it('strips a credentials field from --json output even if the server sent one', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c1', providerId: 'openai', label: 'Main', enabled: true, credentials: { apiKey: 'sk-leaked-secret' } },
    ]);
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'list', '--json']);
    const printed = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
    expect(printed).not.toContain('credentials');
    expect(printed).not.toContain('sk-leaked-secret');
  });

  it('prints table with connections (no --json)', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c1', providerId: 'openai', label: 'Main', endpoint: 'https://api.openai.com/v1', enabled: true },
      { id: 'c2', providerId: 'ollama', label: 'Local', enabled: false },
    ]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'list']);
    const out = lines.join('\n');
    expect(out).toContain('c1');
    expect(out).toContain('openai');
    expect(out).toContain('c2');
    expect(out).toContain('ollama');
  });

  it('a connection without endpoint shows the default the server resolved (ROUT-547)', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'o1', providerId: 'omniroute', label: 'OmniRoute', resolvedEndpoint: 'http://localhost:20128/v1', enabled: true },
    ]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'list']);
    expect(lines.join('\n')).toContain('http://localhost:20128/v1');
  });

  it('shows the upstream name next to the provider of a custom connection', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c9', providerId: 'custom', providerName: 'deepseek', label: 'DeepSeek', enabled: true },
    ]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'list']);
    expect(lines.join('\n')).toContain('custom (deepseek)');
  });

  it('prints message when no connections', async () => {
    mockApi.mockResolvedValueOnce([]);
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'list']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No connections configured'));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValueOnce(new Error('Network error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Network error'));
  });
});

// ── add ───────────────────────────────────────────────────────────────────────

describe('connections add', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('adds a connection with --api-key, defaults enabled true', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'Main', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'Main', '--api-key', 'sk-abc']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', {
      providerId: 'openai',
      label: 'Main',
      credentials: { apiKey: 'sk-abc' },
      enabled: true,
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('c1'));
  });

  it('adds an omniroute connection without endpoint: the service supplies the default (ROUT-616)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c3', providerId: 'omniroute', label: 'OmniRoute', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'omniroute', '--label', 'OmniRoute', '--api-key', 'sk-o']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({ providerId: 'omniroute', credentials: { apiKey: 'sk-o' } }));
  });

  it('adds an ollama-cloud connection with its key; the service supplies the endpoint (ROUT-649)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c4', providerId: 'ollama-cloud', label: 'Ollama Cloud', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'ollama-cloud', '--label', 'Ollama Cloud', '--api-key', 'k-oc']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({ providerId: 'ollama-cloud', credentials: { apiKey: 'k-oc' } }));
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.not.objectContaining({ endpoint: expect.anything() }));
  });

  it('adds a connection with --endpoint', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c2', providerId: 'ollama', label: 'Local', credentials: undefined, endpoint: 'http://localhost:11434/v1', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'ollama', '--label', 'Local', '--endpoint', 'http://localhost:11434/v1']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', {
      providerId: 'ollama',
      label: 'Local',
      credentials: {},
      endpoint: 'http://localhost:11434/v1',
      enabled: true,
    });
  });

  it('sends --provider-name for a custom connection', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c9', providerId: 'custom', label: 'DeepSeek', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync([
      'node', 'routerly', 'add', '--provider-id', 'custom', '--provider-name', 'deepseek',
      '--label', 'DeepSeek', '--endpoint', 'https://api.deepseek.com/v1',
    ]);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({
      providerId: 'custom',
      providerName: 'deepseek',
    }));
  });

  it('omits providerName when the flag is absent', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'Main', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'Main']);
    expect(mockApi.mock.calls[0]?.[2]).not.toHaveProperty('providerName');
  });

  it('omits label when the flag is absent and reports the name the server picked', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c7', providerId: 'openai', label: 'openai-2', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'sk-abc']);
    expect(mockApi.mock.calls[0]?.[2]).not.toHaveProperty('label');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('openai-2'));
  });

  it('prints the server message when the label is already taken', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(400, 'Label "Main" is already used by another connection'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'Main']))
      .rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already used by another connection'));
  });

  it('--no-enabled adds a disabled connection', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c3', providerId: 'openai', label: 'Disabled one', credentials: undefined, enabled: false });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'Disabled one', '--no-enabled']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({ enabled: false }));
  });

  it('--credentials-json merges/overrides credentials', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c4', providerId: 'anthropic', label: 'Anthropic', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync([
      'node', 'routerly', 'add', '--provider-id', 'anthropic', '--label', 'Anthropic',
      '--api-key', 'sk-old', '--credentials-json', '{"apiKey":"sk-new","extra":"x"}',
    ]);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({
      credentials: { apiKey: 'sk-new', extra: 'x' },
    }));
  });

  it('--credentials-json invalid JSON exits 1', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync([
      'node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'Main', '--credentials-json', '{bad json',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--credentials-json'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('exits 1 with ApiError message on API failure', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(400, 'Unknown providerId'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'bogus', '--label', 'X'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('400'));
  });

  it.each([
    ['a missing file', 'The auth file does not exist on the host running Routerly'],
    ['invalid JSON', 'The auth file is not valid JSON'],
    ['an incomplete login', 'The auth file has no ChatGPT login (tokens.access_token and tokens.refresh_token are required)'],
  ])('openai-oauth --api-key with %s exits 1 with the server message and adds nothing (ROUT-699)', async (_case, message) => {
    mockApi.mockRejectedValueOnce(new ApiError(400, message));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai-oauth', '--api-key', '/tmp/x/auth.json']))
      .rejects.toThrow('exit');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({ credentials: expect.objectContaining({ apiKey: '/tmp/x/auth.json' }) }));
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('Connection added'));
  });

  it('exits 1 with generic error message on non-ApiError failure', async () => {
    mockApi.mockRejectedValueOnce(new Error('network failure'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--label', 'X'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network failure'));
  });

  it('builds the credentials object from cloud (bedrock) flags', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c5', providerId: 'bedrock', label: 'AWS', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync([
      'node', 'routerly', 'add', '--provider-id', 'bedrock', '--label', 'AWS',
      '--aws-region', 'us-east-1', '--aws-access-key-id', 'AKIA', '--aws-secret-access-key', 'secret',
    ]);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({
      credentials: { awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA', awsSecretAccessKey: 'secret' },
    }));
  });

  it('only includes credential keys the user passed', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c6', providerId: 'azure', label: 'Az', credentials: undefined, enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync([
      'node', 'routerly', 'add', '--provider-id', 'azure', '--label', 'Az',
      '--azure-resource-name', 'res', '--api-key', 'k',
    ]);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({
      credentials: { apiKey: 'k', azureResourceName: 'res' },
    }));
  });
});

// ── edit ──────────────────────────────────────────────────────────────────────

describe('connections edit', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('PATCHes only the fields passed (label only)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'New', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'edit', 'c1', '--label', 'New']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { label: 'New' });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('updated'));
  });

  it('includes a credentials object only when a credential flag is passed', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'M', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'edit', 'c1', '--api-key', 'sk-new', '--no-enabled']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', {
      enabled: false,
      credentials: { apiKey: 'sk-new' },
    });
  });

  it('explains the effect of --no-enabled (ROUT-861)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'M', enabled: false });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'edit', 'c1', '--no-enabled']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('out of routing'));
  });

  it('PATCHes providerName when --provider-name is passed', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'custom', label: 'DS', enabled: true });
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'edit', 'c1', '--provider-name', 'deepseek']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { providerName: 'deepseek' });
  });

  it('errors and exits 1 when nothing is passed', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'edit', 'c1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('nothing to update'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('accepts the label and patches by id (ROUT-475)', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => ({ id: 'c1', label: 'New' }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'Main', '--label', 'New']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { label: 'New' });
  });

  it('handles 404 like remove', async () => {
    mockWithList([{ id: 'missing', label: 'Gone' }], () => { throw new ApiError(404, 'Not found'); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'edit', 'missing', '--label', 'X'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Error: Connection "missing" not found. Run \`routerly connections list\``));
  });

  it('--credentials-json invalid JSON exits 1', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync([
      'node', 'routerly', 'edit', 'c1', '--credentials-json', '{bad',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--credentials-json'));
    expect(mockApi).not.toHaveBeenCalled();
  });
});

// ── show ──────────────────────────────────────────────────────────────────────

describe('connections show', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints a detail view and strips credentials (--json)', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c1', providerId: 'openai', label: 'Main', enabled: true, credentials: { apiKey: 'sk-leaked-secret' } },
    ]);
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'show', 'c1', '--json']);
    const printed = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
    expect(printed).toContain('"c1"');
    expect(printed).not.toContain('credentials');
    expect(printed).not.toContain('sk-leaked-secret');
  });

  it('prints a detail view without credentials (table)', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c1', providerId: 'openai', label: 'Main', enabled: true, credentials: { apiKey: 'sk-leaked-secret' } },
    ]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'show', 'c1']);
    const out = lines.join('\n');
    expect(out).toContain('c1');
    expect(out).toContain('openai');
    expect(out).not.toContain('sk-leaked-secret');
  });

  it('shows the upstream provider name of a custom connection', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c9', providerId: 'custom', providerName: 'deepseek', label: 'DeepSeek', enabled: true },
    ]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'show', 'c9']);
    const out = lines.join('\n');
    expect(out).toContain('Provider name');
    expect(out).toContain('deepseek');
  });

  it('exits 1 when the connection is not found', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', providerId: 'openai', label: 'Main', enabled: true }]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'show', 'missing'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Error: Connection "missing" not found. Run \`routerly connections list\``));
  });
});

// ── remove ────────────────────────────────────────────────────────────────────

describe('connections remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('calls DELETE and prints success', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    const cmd = makeConnectionsCommand();
    await cmd.parseAsync(['node', 'routerly', 'remove', 'c1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/connections/c1');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('c1'));
  });

  it('accepts the label and deletes by id (ROUT-475/490)', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => undefined);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'remove', 'Main']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/connections/c1');
  });

  it('exits 1 on 404', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'remove', 'missing-id'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`Error: Connection "missing-id" not found. Run \`routerly connections list\``));
  });

  it('exits 1 with generic error on non-404 failure', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => { throw new Error('internal error'); });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeConnectionsCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'remove', 'c1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('internal error'));
  });
});

// ── sync / catalog-sync (ROUT-437) ────────────────────────────────────────────

describe('connections sync', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  const summary = { added: ['openai/x'], unavailable: [], restored: [], skipped: [], catalogAvailable: true };

  it('resolves the label and POSTs the sync', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', label: 'openai' }]).mockResolvedValueOnce(summary);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'sync', 'openai']);
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/connections/c1/sync');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1 added'));
  });

  it('--json prints the summary', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', label: 'openai' }]).mockResolvedValueOnce(summary);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'sync', 'c1', '--json']);
    const printed = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
    expect(JSON.parse(printed)).toEqual(summary);
  });

  it('explains when catalog sync is off and exits 1', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', label: 'openai' }]).mockRejectedValueOnce(new ApiError(400, 'Catalog sync is off for this connection', 'catalog_sync_disabled'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'sync', 'c1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--catalog-sync'));
  });
});

describe('connections --quota', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  const q = '{"header":false}';

  it('edit sends the parsed quota', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota', q]);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { quota: { header: false } });
  });

  it('edit --clear-quota sends null', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--clear-quota']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { quota: null });
  });

  it('add sends quota; omits it when not given', async () => {
    mockApi.mockResolvedValue({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k', '--quota', q]);
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ quota: { header: false } });
    mockApi.mockClear();
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('quota');
  });

  it('rejects invalid JSON and --quota with --clear-quota', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota', '{nope'])).rejects.toThrow('exit');
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota', q, '--clear-quota'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('connections --quota-based (ROUT-1059)', () => {
  it('edit sends the flag, and --clear-quota-based sends null', async () => {
    mockApi.mockResolvedValue({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: true });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--no-quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: false });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--clear-quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: null });
    mockApi.mockReset();
  });

  it('add sends the flag only when given', async () => {
    mockApi.mockResolvedValue({ id: 'c2', label: 'openai-2', sync: { added: [] } });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k', '--no-quota-based']);
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ quotaBased: false });
  });
});

describe('connections --quota-cost (ROUT-1061)', () => {
  let out: string[]
  beforeEach(() => {
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    mockWithList([{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true }], () => ({ id: 'c1', label: 'Sub' }))
  })
  const run = (...args: string[]) => makeConnectionsCommand().parseAsync(['node', 'routerly', ...args])
  const writes = () => mockApi.mock.calls.filter(c => c[0] !== 'GET')

  it('add and edit send both prices as numbers, 0 included', async () => {
    await run('add', '--provider-id', 'anthropic-oauth', '--api-key', 't', '--quota-cost-input', '15', '--quota-cost-output', '75.5')
    expect(writes()[0]![2]).toMatchObject({ quotaCost: { inputPerMillion: 15, outputPerMillion: 75.5 } })
    mockApi.mockClear()
    await run('edit', 'c1', '--quota-cost-input', '0', '--quota-cost-output', '0')
    expect(writes()[0]![2]).toEqual({ quotaCost: { inputPerMillion: 0, outputPerMillion: 0 } })
  })

  it('--clear-quota-cost sends null; add without the flags sends no quotaCost', async () => {
    await run('edit', 'c1', '--clear-quota-cost')
    expect(writes()[0]![2]).toEqual({ quotaCost: null })
    mockApi.mockClear()
    await run('add', '--provider-id', 'openai', '--api-key', 'k')
    expect(writes()[0]![2]).not.toHaveProperty('quotaCost')
  })

  it.each([
    [['--quota-cost-input', '1'], 'must be given together'],
    [['--quota-cost-input', '-1', '--quota-cost-output', '1'], '--quota-cost-input must be a number >= 0'],
    [['--quota-cost-input', '1', '--quota-cost-output', 'abc'], '--quota-cost-output must be a number >= 0'],
    [['--quota-cost-input', ' ', '--quota-cost-output', '1'], '--quota-cost-input must be a number >= 0'],
  ])('refuses %j on add and edit without calling the API', async (flags, message) => {
    await run('edit', 'c1', ...flags)
    await run('add', '--provider-id', 'openai', '--api-key', 'k', ...flags)
    expect(out.filter(l => l.includes(message))).toHaveLength(2)
    expect(writes()).toEqual([])
  })

  it('--clear-quota-cost cannot be mixed with a price', async () => {
    await run('edit', 'c1', '--clear-quota-cost', '--quota-cost-input', '1')
    expect(out.join('\n')).toContain('cannot be used with')
    expect(writes()).toEqual([])
  })

  it.each([
    [{ providerId: 'anthropic-oauth' }, 'public list price of each model'],
    [{ providerId: 'anthropic-oauth', quotaCost: { inputPerMillion: 15, outputPerMillion: 75 } }, '$15 input / $75 output per 1M tokens'],
    [{ providerId: 'openai' }, 'not used (pay-per-use connection'],
    [{ providerId: 'openai', quotaCost: { inputPerMillion: 1, outputPerMillion: 2 } }, '(not used: pay-per-use connection)'],
  ])('show describes %j', async (over, text) => {
    mockWithList([{ id: 'c1', label: 'Sub', enabled: true, ...over }], () => ({}))
    await run('show', 'c1')
    expect(out.join('\n')).toContain(text)
  })

  it('show --json carries quotaCost', async () => {
    const quotaCost = { inputPerMillion: 15, outputPerMillion: 75 }
    mockWithList([{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true, quotaCost }], () => ({}))
    await run('show', 'c1', '--json')
    expect(JSON.parse(out.join('\n')).quotaCost).toEqual(quotaCost)
  })
})

describe('connections quota weights (ROUT-1258)', () => {
  let out: string[]
  const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], freeWindow: 'unified-7d' }
  beforeEach(() => {
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })
  const run = (...args: string[]) => makeConnectionsCommand().parseAsync(['node', 'routerly', ...args])
  const writes = () => mockApi.mock.calls.filter(c => c[0] !== 'GET')
  const sub = (over: Record<string, unknown> = {}) => [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true, quota: stored, ...over }]

  it('edit --quota-weights keeps the stored declared windows and freeWindow', async () => {
    mockWithList(sub(), () => ({ id: 'c1', label: 'Sub' }))
    await run('edit', 'Sub', '--quota-weights', '{"output":5,"cacheRead":0}')
    expect(writes()).toEqual([['PATCH', '/api/connections/c1', { quota: { ...stored, weights: { output: 5, cacheRead: 0 } } }]])
  })

  it('edit --clear-quota-weights removes only the weights; a quota left empty is cleared', async () => {
    mockWithList(sub({ quota: { ...stored, weights: { output: 5 } } }), () => ({}))
    await run('edit', 'c1', '--clear-quota-weights')
    expect(writes()).toEqual([['PATCH', '/api/connections/c1', { quota: stored }]])
    mockApi.mockClear()
    mockWithList(sub({ quota: { weights: { output: 5 } } }), () => ({}))
    await run('edit', 'c1', '--clear-quota-weights')
    expect(writes()).toEqual([['PATCH', '/api/connections/c1', { quota: null }]])
  })

  it.each([
    [['--quota-weights', '{"output":1}', '--clear-quota-weights'], 'mutually exclusive'],
    [['--quota-weights', '{"output":1}', '--quota', '{}'], 'mutually exclusive'],
    [['--clear-quota-weights', '--clear-quota'], 'mutually exclusive'],
    [['--quota-weights', '{nope'], 'Invalid quota-weights JSON'],
    [['--quota-weights', '{}'], 'at least one of input, output, cacheRead, cacheWrite'],
    [['--quota-weights', 'null'], 'at least one of input, output, cacheRead, cacheWrite'],
    [['--quota-weights', '[1]'], 'at least one of input, output, cacheRead, cacheWrite'],
  ])('edit refuses %j without writing', async (flags, message) => {
    mockWithList(sub(), () => ({}))
    await run('edit', 'c1', ...flags)
    expect(out.join('\n')).toContain(message)
    expect(writes()).toEqual([])
  })

  it('edit shows the API error of a viewer (403) and exits 1', async () => {
    mockApi.mockImplementation((async (method: string) => {
      if (method === 'GET') return sub()
      throw new ApiError(403, 'Forbidden: connections:manage required')
    }) as never)
    await run('edit', 'c1', '--quota-weights', '{"output":1}')
    expect(out.join('\n')).toContain('connections:manage')
    expect(process.exit).toHaveBeenCalledWith(1)
  })

  it('show prints the effective weights per model with their origin, n/a when unknown', async () => {
    const weights = [{
      modelId: 'sub/claude-x',
      input: { value: 1, origin: 'price', priceProvider: 'anthropic' },
      output: { value: 5, origin: 'set' },
      cacheRead: { value: 0.1, origin: 'price' },
      cacheWrite: { value: null, origin: 'unknown' },
    }]
    mockWithList(sub(), (_m, path) => (path === '/api/connections/c1/quota' ? { windows: [], weights } : {}))
    await run('show', 'c1')
    const text = out.join('\n')
    expect(text).toContain('Quota weights (per model, relative to input):')
    expect(text).toContain('sub/claude-x  input 1 (price, anthropic)  output 5 (set)  cache read 0.1 (price)  cache write n/a')
  })

  it('show still prints the connection when the weights cannot be read', async () => {
    mockWithList(sub(), (_m, path) => { if (path === '/api/connections/c1/quota') throw new ApiError(500, 'store down'); return {} })
    await run('show', 'c1')
    expect(out.join('\n')).toContain('Quota weights: n/a (store down)')
    expect(process.exit).not.toHaveBeenCalled()
  })

  it('show says the weights are not used on a pay-per-use connection, and when there is no model', async () => {
    mockWithList(sub({ providerId: 'openai', quota: undefined }), () => ({ windows: [], weights: [] }))
    await run('show', 'c1')
    expect(out.join('\n')).toContain('Quota weights (not used: pay-per-use connection): no models')
    const one = { modelId: 'openai/x', input: { value: 1, origin: 'price' }, output: { value: 4, origin: 'price' }, cacheRead: { value: null, origin: 'unknown' }, cacheWrite: { value: null, origin: 'unknown' } }
    mockWithList(sub({ providerId: 'openai', quota: undefined }), () => ({ windows: [], weights: [one] }))
    await run('show', 'c1')
    expect(out.join('\n')).toContain('Quota weights (per model, relative to input; not used: pay-per-use connection):')
  })
})

describe('connections quota alerts (ROUT-1295)', () => {
  let out: string[]
  const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }] }
  beforeEach(() => {
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  })
  const run = (...args: string[]) => makeConnectionsCommand().parseAsync(['node', 'routerly', ...args])
  const sub = (quota: unknown) => [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true, quota }]

  it('show prints the thresholds, or off when none', async () => {
    mockWithList(sub({ ...stored, alertAt: [50, 80] }), () => ({ windows: [] }))
    await run('show', 'c1')
    expect(out.join('\n')).toContain('Alerts at: 50%, 80%')
    out.length = 0
    mockWithList(sub(stored), () => ({ windows: [] }))
    await run('show', 'c1')
    expect(out.join('\n')).toContain('Alerts: off')
  })

  it('quota prints the thresholds from the quota answer, or off when empty', async () => {
    mockWithList(sub(stored), () => ({ windows: [], alertAt: [50, 80] }))
    await run('quota', 'c1')
    expect(out.join('\n')).toContain('Alerts at: 50%, 80%')
    out.length = 0
    mockWithList(sub(stored), () => ({ windows: [], alertAt: [] }))
    await run('quota', 'c1')
    expect(out.join('\n')).toContain('Alerts: off')
  })

  it('edit --quota sends alertAt as given (the whole quota is replaced)', async () => {
    mockWithList(sub(stored), () => ({ id: 'c1' }))
    await run('edit', 'c1', '--quota', '{"alertAt":[50,80]}')
    expect(mockApi.mock.calls.filter(c => c[0] !== 'GET')).toEqual([['PATCH', '/api/connections/c1', { quota: { alertAt: [50, 80] } }]])
  })
})

describe('connections --catalog-sync', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('edit sends catalogSync', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--catalog-sync']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { catalogSync: true });
  });

  it('add omits catalogSync when no flag is given', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('catalogSync');
  });

  it('add --no-catalog-sync sends false', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k', '--no-catalog-sync']);
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ catalogSync: false });
  });

  it('add --json prints the connection with the sync summary and no credentials', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai', credentials: { apiKey: 'sk-***' }, sync: { added: ['openai/gpt-4o-mini'], unavailable: [], restored: [], skipped: [], catalogAvailable: true } });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k', '--json']);
    const out = JSON.parse(String(log.mock.calls[0]![0]));
    expect(out.sync.added).toEqual(['openai/gpt-4o-mini']);
    expect(out).not.toHaveProperty('credentials');
  });
});

describe('connections models (removed, ROUT-862)', () => {
  it('has no models subcommand: nothing is read from the provider', () => {
    expect(makeConnectionsCommand().commands.map(c => c.name())).not.toContain('models');
  });
});

describe('connections catalog and import (ROUT-768)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  const list = [{ id: 'c1', providerId: 'openai', label: 'openai', enabled: true }];
  const cat = [
    { id: 'gpt-a', contextWindow: 128000, pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 }, present: true },
    { id: 'gpt-b', contextWindow: 0, pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 }, present: false },
    { id: 'gpt-c', contextWindow: 0, pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 }, present: false },
  ];
  const out = () => vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
  const importCall = () => mockApi.mock.calls.find(c => c[0] === 'POST');

  it('catalog lists the connection catalog and marks what is on the connection', async () => {
    mockWithList(list, () => cat);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'openai']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/connections/c1/catalog');
    expect(out()).toContain('gpt-b');
    expect(out()).toContain('3 models, 1 already on "openai"');
  });

  it('catalog has no Verified column and the 422 says the provider has no models (ROUT-938)', async () => {
    mockWithList(list, () => cat);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'openai']);
    expect(out()).not.toContain('Verified');
  });

  it('catalog 422 for a provider with no model: the error says add by hand (ROUT-938)', async () => {
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockWithList(list, () => { throw new ApiError(422, 'The catalog has no models for provider "openai"; add the model by hand'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'openai'])).rejects.toThrow('exit');
    const text = errs.join('\n');
    expect(text).toContain('add the model by hand');
  });


  it('catalog has no Offered column: nothing says what the provider serves (ROUT-862)', async () => {
    mockWithList(list, () => cat);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'openai']);
    expect(out()).not.toContain('Offered');
  });

  it('catalog --json prints the entries with present', async () => {
    mockWithList(list, () => cat);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'openai', '--json']);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])[0]).toMatchObject({ id: 'gpt-a', present: true });
  });

  it('import reports a model the catalog does not list as not_in_catalog (ROUT-938)', async () => {
    mockWithList(list, () => ({ added: [], skipped: [{ upstreamModelId: 'x', reason: 'not_in_catalog' }] }));
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'c1', 'x'])).rejects.toThrow('exit');
    expect(out()).toContain('x (not_in_catalog)');
    expect(out()).not.toMatch(/verified/i);
  });

  it('import posts the models enabled and prints added and skipped', async () => {
    mockWithList(list, () => ({ added: ['openai/gpt-a'], skipped: [{ upstreamModelId: 'gpt-b', reason: 'already_present' }] }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai', 'gpt-a', 'gpt-b']);
    expect(importCall()).toEqual(['POST', '/api/connections/c1/models/import', { models: ['gpt-a', 'gpt-b'], enabled: true }]);
    expect(out()).toContain('openai/gpt-a');
    expect(out()).toContain('gpt-b (already_present)');
  });

  it('--kind sends the kind for every model; a value outside chat, embedding, decision is refused (ROUT-1106)', async () => {
    mockWithList(list, () => ({ added: ['openai/gpt-a'], skipped: [] }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai', 'gpt-a', '--kind', 'embedding']);
    expect(importCall()![2]).toEqual({ models: ['gpt-a'], enabled: true, kind: 'embedding' });
    const cmd = makeConnectionsCommand().exitOverride();
    for (const c of cmd.commands) c.exitOverride().configureOutput({ writeErr: () => {} });
    await expect(cmd.parseAsync(['node', 'routerly', 'import', 'openai', 'gpt-a', '--kind', 'image'])).rejects.toThrow(/chat, embedding, decision/);
  });

  it('--no-enable sends enabled:false', async () => {
    mockWithList(list, () => ({ added: ['openai/gpt-a'], skipped: [] }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai', 'gpt-a', '--no-enable']);
    expect(importCall()![2]).toEqual({ models: ['gpt-a'], enabled: false });
    expect(out()).toContain('(disabled)');
  });

  it('--all imports every catalog model that is not on the connection yet', async () => {
    mockWithList(list, (m, p) => (m === 'GET' && p.endsWith('/catalog') ? cat : { added: ['openai/gpt-b', 'openai/gpt-c'], skipped: [] }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai', '--all']);
    expect(importCall()![2]).toEqual({ models: ['gpt-b', 'gpt-c'], enabled: true });
  });

  it('needs model ids or --all, not both, and exits 1', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    mockWithList(list, () => ({}));
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai'])).rejects.toThrow('exit');
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'openai', 'x', '--all'])).rejects.toThrow('exit');
    expect(importCall()).toBeUndefined();
    exit.mockRestore();
  });

  it('exits 1 when nothing was imported', async () => {
    mockWithList(list, () => ({ added: [], skipped: [{ upstreamModelId: 'x', reason: 'not_in_catalog' }] }));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'import', 'c1', 'x'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});

describe('connections quota', () => {
  const w = { window: 'unified-5h', kind: 'session', unit: 'percent', limit: 100, used: 42, remaining: 58, resetsAt: '2026-01-01T15:00:00Z', readAt: '2026-01-01T12:00:00Z', origin: 'header', stale: false };

  it('prints the windows with source and stale marker; --json prints the raw answer', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockWithList([{ id: 'c1', label: 'Main' }], (_m, path) => (path === '/api/connections/c1/quota' ? { windows: [w, { ...w, window: 'unified-7d', origin: 'measured', stale: true }] } : undefined));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'Main']);
    const out = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('unified-5h');
    expect(out).toContain('header');
    expect(out).toContain('(stale)');
    log.mockClear();
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1', '--json']);
    expect(JSON.parse(String(log.mock.calls[0]![0])).windows).toHaveLength(2);
  });

  it('says so when no window is known', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockWithList([{ id: 'c1', label: 'Main' }], () => ({ windows: [] }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1']);
    const out = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('No quota window known');
    expect(out).toContain('Pause state unknown'); // no pause field: unknown, never 'not paused'
  });
});

// ── github-copilot device authorization (ROUT-655) ───────────────────────────

describe('connections authorize', () => {
  const device = { deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 0 };
  beforeEach(() => {
    mockApi.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('runs the device flow and creates the connection with the authorization id', async () => {
    mockApi
      .mockResolvedValueOnce(device)
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'authorized', authorizationId: 'auth-1' })
      .mockResolvedValueOnce({ id: 'c9', label: 'Copilot' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'authorize', '--label', 'Copilot']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({
      providerId: 'github-copilot', label: 'Copilot', credentials: { authorizationId: 'auth-1' },
    }));
    expect(vi.mocked(console.log).mock.calls.join('\n')).toContain('ABCD-1234');
  });

  it('re-authorizes a connection given by label', async () => {
    mockApi
      .mockResolvedValueOnce([{ id: 'c9', label: 'copilot' }])
      .mockResolvedValueOnce(device)
      .mockResolvedValueOnce({ status: 'authorized', authorizationId: 'auth-2' })
      .mockResolvedValueOnce({});
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'authorize', '--connection', 'copilot']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c9', { credentials: { authorizationId: 'auth-2' } });
  });

  it.each([['denied', /denied/], ['expired', /expired/], ['no_access', /no access/]])('exits 1 on %s', async (status, message) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    mockApi.mockResolvedValueOnce(device).mockResolvedValueOnce({ status });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'authorize'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(message));
    exit.mockRestore();
  });
});

// ── OpenAI account login ──────────────────────────────────────────────────────

describe('connections login / test', () => {
  const snap = { loginId: 'l1', status: 'pending', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234', expiresAt: 'x', interval: 1 };
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('login --no-wait prints the snapshot and does not poll', async () => {
    mockApi.mockResolvedValueOnce(snap);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'login', '--no-wait', '--label', 'X']);
    expect(mockApi).toHaveBeenCalledTimes(1);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/oauth/openai/login', { label: 'X', connectionId: undefined });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('ABCD-1234'));
  });

  it('login polls until completed', async () => {
    mockApi.mockResolvedValueOnce(snap).mockResolvedValueOnce({ ...snap, status: 'completed', connectionId: 'c9' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'login']);
    expect(mockApi).toHaveBeenLastCalledWith('GET', '/api/oauth/openai/login/l1');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('c9'));
  });

  it('login-cancel calls DELETE', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'login-cancel', 'l1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/oauth/openai/login/l1');
  });

  it('test exits 1 when credentials are not ok', async () => {
    mockApi.mockResolvedValueOnce({ ok: false, error: 'reconnect' });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'test', 'c1']);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});

// ── pause and quota (ROUT-1277) ────────────────────────────────────────────────

describe('connections quota and list with the pause (ROUT-1277)', () => {
  const TZ = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'Europe/Rome'; });
  afterEach(() => { if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });
  const local = (iso: string) => new Date(iso).toLocaleString();
  const pct = { window: 'unified-5h', kind: 'session', unit: 'percent', limit: 100, used: 42, remaining: 58, resetsAt: '2026-12-08T15:00:00Z', readAt: '2026-12-08T12:00:00Z', origin: 'header', stale: false };
  const req = { window: 'requests', kind: 'rolling', unit: 'requests', limit: 50, used: 12, remaining: 38, resetsAt: '2026-12-08T12:01:00Z', readAt: '2026-12-08T12:00:00Z', origin: 'header', stale: false };
  const tok = { ...req, window: 'tokens', unit: 'tokens', limit: 40000, used: 1500, remaining: 38500 };
  const connPause = { until: '2026-12-09T08:30:00Z', window: 'unified-5h', source: 'provider', scope: 'connection' };
  const modelPause = { until: '2026-12-09T08:30:00Z', window: 'unified-7d_opus', source: 'provider', scope: 'models', modelIds: ['opus', 'sonnet'] };
  const lines = () => vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('quota: local reset time in the fixed TZ, units shown, connection pause with the resume command', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => ({ windows: [pct, req, tok], weights: [], pause: connPause }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1']);
    const out = lines();
    expect(new Date('2026-12-08T15:00:00Z').getHours()).toBe(16); // 15:00 UTC = 16:00 in Rome: the zone is applied
    expect(out).toContain(local('2026-12-08T15:00:00Z'));
    expect(out).not.toContain('2026-12-08T15:00:00Z');
    expect(out).toContain('12 requests');
    expect(out).toContain('1500 tokens');
    expect(out).toContain(`Paused until ${local('2026-12-09T08:30:00Z')} · window unified-5h · source provider`);
    expect(out).toContain('Resume now: routerly resilience reset --level connection --id c1 --include-models (requires resilience:manage)');
  });

  it('quota: a models pause names the models; no pause prints no pause line; --json is the API body', async () => {
    const body = { windows: [pct], weights: [], pause: modelPause };
    mockWithList([{ id: 'c1', label: 'Main' }], () => body);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1']);
    expect(lines()).toContain('· models: opus, sonnet');
    vi.mocked(console.log).mockClear();
    mockWithList([{ id: 'c1', label: 'Main' }], () => ({ ...body, pause: null }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1']);
    expect(lines()).not.toContain('Paused');
    vi.mocked(console.log).mockClear();
    mockWithList([{ id: 'c1', label: 'Main' }], () => body);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1', '--json']);
    expect(JSON.parse(lines())).toEqual(body);
  });

  it('quota: no window and no pause says no reading, never 0%', async () => {
    mockWithList([{ id: 'c1', label: 'Main' }], () => ({ windows: [], weights: [], pause: connPause }));
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'quota', 'c1']);
    expect(lines()).toContain('No quota window known');
    expect(lines()).toContain('Paused until');
    expect(lines()).not.toContain('0%');
  });

  it('list: Quota and Paused until columns; no reading, models count, unknown', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true, windows: [pct], pause: connPause },
      { id: 'c2', providerId: 'anthropic', label: 'Key', enabled: true, windows: [req, tok], pause: modelPause },
      { id: 'c3', providerId: 'openai', label: 'Plain', enabled: true, windows: [], pause: null },
      { id: 'c4', providerId: 'openai', label: 'Off', enabled: true, windows: [] },
    ]);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'list']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/connections?quota=1');
    const out = lines();
    expect(out).toContain('Quota');
    expect(out).toContain('Paused until');
    expect(out).toContain('unified-5h 42%');
    expect(out).toContain('12/50 requests');
    expect(out).toContain('1500/40000 tokens');
    expect(out).toContain('no reading');
    expect(out).toContain('(models: 2)');
    expect(out).toContain('unknown');
    expect(out).not.toContain('0%');
  });

  it('list --json: the API array with windows and pause, credentials removed', async () => {
    const row = { id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true, windows: [pct], pause: connPause };
    mockApi.mockResolvedValueOnce([{ ...row, credentials: { oauthToken: 'secret' } }]);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'list', '--json']);
    expect(JSON.parse(lines())).toEqual([row]);
  });
});

describe('connections catalog (ROUT-1147)', () => {
  it('a subscription entry says subscription in both price cells, a priced one keeps its price', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const row = (id: string, extra: object) => ({ id, contextWindow: 200000, present: false, pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.015 }, ...extra });
    mockApi.mockResolvedValueOnce([{ id: 'c1', label: 'anthropic' }]).mockResolvedValueOnce([
      row('sub-model', { billing: 'subscription', pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 } }), row('paid-model', {})]);
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'catalog', 'anthropic']);
    const lines = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n').split('\n');
    expect(lines.find(l => l.includes('sub-model'))!.match(/subscription/g)).toHaveLength(2);
    expect(lines.find(l => l.includes('paid-model'))).toContain('0.015');
  });
});

// ── provider quota read (ROUT-1369) ───────────────────────────────────────────

describe('connections: provider quota read', () => {
  let lines: string[];
  const c1 = { id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', enabled: true };
  const providerRead = { state: 'ok', supported: true, lastReadAt: '2026-12-09T10:00:00.000Z', nextReadAt: '2026-12-09T10:01:00.000Z', errorCategory: 'auth' };
  const run = (...args: string[]) => makeConnectionsCommand().parseAsync(['node', 'routerly', ...args]);
  const out = () => lines.join('\n');
  beforeEach(() => {
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); });
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  });

  it('quota prints the read state, also with no window; off shows the state alone', async () => {
    mockWithList([c1], () => ({ windows: [], providerRead }));
    await run('quota', 'c1');
    expect(out()).toMatch(/Provider read: ok · last .+ · next .+ · error auth/);
    lines = [];
    mockWithList([c1], () => ({ windows: [], providerRead: { state: 'disabled', supported: true, lastReadAt: null, nextReadAt: null, errorCategory: null } }));
    await run('quota', 'c1');
    expect(lines).toContain('Provider read: disabled');
  });

  it.each([[true, 'Read now.'], [false, 'Not read: the last attempt is too recent']])('quota refresh posts and says whether it read (%s)', async (read, message) => {
    mockWithList([c1], () => ({ read, providerRead, windows: [] }));
    await run('quota', 'refresh', 'Claude');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections/c1/quota/refresh');
    expect(out()).toContain(message);
    expect(out()).toContain('Provider read: ok');
  });

  it('quota refresh --json prints the response body', async () => {
    mockWithList([c1], () => ({ read: true, providerRead, windows: [] }));
    await run('quota', 'refresh', 'c1', '--json');
    expect(JSON.parse(out())).toEqual({ read: true, providerRead, windows: [] });
  });

  it.each([[403, 'Forbidden'], [409, 'This provider has no quota read']])('quota refresh reports a %s', async (status, message) => {
    mockWithList([c1], () => { throw new ApiError(status, message); });
    await expect(run('quota', 'refresh', 'c1')).rejects.toThrow('exit');
    expect(out()).toContain(`API error ${status}: ${message}`);
  });

  it('edit --quota-provider flags and --quota-weights make one PATCH that keeps the rest of the quota', async () => {
    const quota = { alertAt: [50], weights: { input: 2 }, provider: { enabled: false, historyHours: 48 } };
    mockWithList([{ ...c1, quota }], () => ({ ...c1 }));
    await run('edit', 'c1', '--quota-provider', 'on', '--quota-provider-interval', '120', '--quota-weights', '{"output":5}');
    const patches = mockApi.mock.calls.filter(c => c[0] === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]![2]).toEqual({ quota: { alertAt: [50], weights: { output: 5 }, provider: { enabled: true, historyHours: 48, intervalSec: 120 } } });
  });

  it('add merges the flags over --quota', async () => {
    mockApi.mockResolvedValue(c1 as never);
    await run('add', '--provider-id', 'anthropic-oauth', '--quota', '{"alertAt":[80],"provider":{"historyHours":24}}', '--quota-provider', 'off');
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ quota: { alertAt: [80], provider: { historyHours: 24, enabled: false } } });
  });

  it.each([
    ['--quota-provider', 'yes'],
    ['--quota-provider-interval', '1.5'],
    ['--quota-provider-interval', 'abc'],
  ])('%s %s is refused before any call', async (flag, value) => {
    await expect(run('edit', 'c1', flag, value)).rejects.toThrow('exit');
    await expect(run('add', '--provider-id', 'openai', flag, value)).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it.each([['--quota', '{}'], ['--clear-quota']])('edit refuses %s with the provider flags', async (...extra) => {
    await expect(run('edit', 'c1', '--quota-provider', 'on', ...extra)).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('quota names the `scope` category of a credential that may not read the quota', async () => {
    mockWithList([c1], () => ({ windows: [], providerRead: { ...providerRead, errorCategory: 'scope' } }));
    await run('quota', 'c1');
    expect(out()).toContain('error scope');
  });

  it('quota help says that the newer of provider and header answers', async () => {
    let help = '';
    const cmd = makeConnectionsCommand();
    const quota = cmd.commands.find(c => c.name() === 'quota')!;
    quota.configureOutput({ writeOut: s => { help += s; } });
    quota.outputHelp();
    expect(help).toContain('the most recent one answers');
  });

  it('a 400 names the invalid field', async () => {
    mockWithList([c1], () => { throw Object.assign(new ApiError(400, 'Invalid connection'), { body: { fields: [{ path: 'quota.provider.intervalSec', message: 'too small' }] } }); });
    await expect(run('edit', 'c1', '--quota-provider-interval', '10')).rejects.toThrow('exit');
    expect(out()).toContain('quota.provider.intervalSec: too small');
  });

  it.each([
    [{ provider: { enabled: true, intervalSec: 120 } }, 'on, every 120 s'],
    [{ provider: { enabled: true } }, 'on, every 60 s'],
    [undefined, 'off'],
  ])('show prints the setting %j', async (quota, label) => {
    mockWithList([{ ...c1, ...(quota ? { quota } : {}) }], () => ({ weights: [] }));
    await run('show', 'c1');
    expect(out()).toContain(`Provider read: ${label}`);
  });
});

describe('connections list|quota --router (ROUT-1397)', () => {
  let out: string[]
  const connections = [{ id: 'c1', providerId: 'anthropic-oauth', label: 'Sub', enabled: true }]
  const routers = [{ id: 'r-uuid', name: 'prod' }]
  const week = { window: 'unified-7d', kind: 'weekly', unit: 'percent', limit: 100, used: 50, remaining: 50, readAt: '2026-12-10T10:00:00Z', origin: 'provider', stale: false }
  const session = { ...week, window: 'unified-5h', kind: 'session', throttle: { cap: 80, pacePerHour: 6.4567, paceMark: 56.4, grant: 0.3 } }
  const windows = [session, { ...week, throttle: { cap: 100, grant: 1 } }]
  beforeEach(() => {
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...a) => { out.push(a.join(' ')) })
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit') }) as never)
    answer()
  })
  function answer(quota: () => unknown = () => ({ windows }), listed: () => unknown = () => connections.map(c => ({ ...c, windows }))) {
    mockApi.mockImplementation((async (_method: string, path: string) => {
      if (path === '/api/routers') return routers
      if (path === '/api/connections') return connections
      if (path.startsWith('/api/connections?')) return listed()
      return quota()
    }) as never)
  }
  const run = (...args: string[]) => makeConnectionsCommand().parseAsync(['node', 'routerly', ...args])
  const printed = () => out.join('\n')
  const asked = () => mockApi.mock.calls.map(c => c[1])

  it('resolves a router name and sends its id; an unknown value is sent as given', async () => {
    await run('list', '--router', 'prod')
    expect(asked()).toContain('/api/connections?quota=1&routerId=r-uuid')
    await run('quota', 'c1', '--router', 'r-uuid')
    expect(asked()).toContain('/api/connections/c1/quota?routerId=r-uuid')
    await run('quota', 'c1', '--router', 'other one')
    expect(asked()).toContain('/api/connections/c1/quota?routerId=other%20one')
  })

  it('writes cap, pace and the reduced share, in the list cell and in a Throttle column', async () => {
    await run('list', '--router', 'prod')
    expect(printed()).toContain('cap 80% · pace 6.5%/h · reduced: 30% of requests pass')
    expect(printed()).toContain('cap 100%')
    expect(printed()).not.toContain('reduced: 100%')
    out.length = 0
    await run('quota', 'c1', '--router', 'prod')
    expect(printed()).toContain('Throttle')
    expect(printed()).toContain('cap 80% · pace 6.5%/h · reduced: 30% of requests pass')
  })

  it('--json passes the throttle through', async () => {
    await run('quota', 'c1', '--router', 'prod', '--json')
    expect(JSON.parse(printed()).windows).toEqual(windows)
    out.length = 0
    await run('list', '--router', 'prod', '--json')
    expect(JSON.parse(printed())[0].windows).toEqual(windows)
  })

  it('without --router nothing changes: same query, no Throttle column, no router lookup', async () => {
    answer(() => ({ windows: [week] }), () => connections.map(c => ({ ...c, windows: [week] })))
    await run('list')
    await run('quota', 'c1')
    expect(asked()).toContain('/api/connections?quota=1')
    expect(asked()).toContain('/api/connections/c1/quota')
    expect(asked()).not.toContain('/api/routers')
    expect(printed()).not.toContain('Throttle')
    expect(printed()).not.toContain('cap ')
  })

  it('says when the router has no connection to show', async () => {
    answer(undefined, () => [])
    await run('list', '--router', 'prod')
    expect(printed()).toContain('Router "prod" has no connection')
  })

  it('exits 1 with the status on 403 and 404', async () => {
    for (const [status, message] of [[403, 'Router not assigned to this user'], [404, 'Router not found']] as const) {
      const refuse = () => { throw new ApiError(status, message) }
      answer(refuse, refuse)
      for (const args of [['list', '--router', 'prod'], ['quota', 'c1', '--router', 'prod']]) {
        out.length = 0
        await expect(run(...args)).rejects.toThrow('exit')
        expect(printed()).toContain(message)
      }
    }
  })
})
