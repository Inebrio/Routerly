import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { makeConnectionsCommand } from './connections.js';

vi.mock('../api.js', () => ({
  api: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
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
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/connections');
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
    mockApi.mockResolvedValueOnce([{ id: 'c1', label: 'openai' }]).mockRejectedValueOnce(new ApiError(400, 'catalog_sync_disabled'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'sync', 'c1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--catalog-sync'));
  });
});

describe('connections --quota-based (ROUT-1058)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('edit --quota-based and --no-quota-based send true and false', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: true });
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--no-quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: false });
  });

  it('edit --clear-quota-based sends null (back to derived), and refuses it together with --quota-based', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--clear-quota-based']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/connections/c1', { quotaBased: null });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeConnectionsCommand().parseAsync(['node', 'routerly', 'edit', 'c1', '--quota-based', '--clear-quota-based'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('add sends quotaBased only when the flag is given', async () => {
    mockApi.mockResolvedValue({ id: 'c1', label: 'openai' });
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k', '--no-quota-based']);
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ quotaBased: false });
    mockApi.mockClear();
    await makeConnectionsCommand().parseAsync(['node', 'routerly', 'add', '--provider-id', 'openai', '--api-key', 'k']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('quotaBased');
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
    expect(String(log.mock.calls[0]![0])).toContain('No quota window known');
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
