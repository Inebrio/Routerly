import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi, mockRequireAccount, mockGetCurrentAccount, mockAsk } = vi.hoisted(() => ({
  mockAsk: vi.fn(),
  mockApi: vi.fn(),
  mockRequireAccount: vi.fn(),
  mockGetCurrentAccount: vi.fn(),
}));

vi.mock('../api.js', () => ({
  api: mockApi,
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
vi.mock('../prompt.js', () => ({ ask: mockAsk }));

vi.mock('../store.js', () => ({
  getCurrentAccount: mockGetCurrentAccount,
  requireAccount: mockRequireAccount,
}));

import { makeServiceCommand } from './service.js';
import { ApiError } from '../api.js';

afterEach(() => vi.clearAllMocks());

const account = {
  alias: 'test',
  serverUrl: 'http://localhost:3000',
  email: 'admin@example.com',
  token: 'jwt-test',
  expiresAt: Date.now() + 3_600_000,
};

function makeCmd() {
  const cmd = makeServiceCommand();
  cmd.exitOverride();
  return cmd;
}

async function run(...args: string[]) {
  await makeCmd().parseAsync(['node', 'service', ...args]);
}

// ── service status ─────────────────────────────────────────────────────────────

describe('service status', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints not-logged-in message when no account', async () => {
    mockGetCurrentAccount.mockResolvedValue(null);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    expect(lines.join(' ')).toContain('Not logged in');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('prints status table when logged in', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockResolvedValueOnce({ version: '0.3.0', uptimeSeconds: 125, nodeVersion: 'v22.0.0' }) // system/info
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', listeningAddresses: ['http://127.0.0.1:3000', 'http://192.168.1.10:3000'] }) // settings
      .mockResolvedValueOnce([{}, {}]) // models
      .mockResolvedValueOnce([{}]); // routers
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    const out = lines.join('\n');
    expect(out).toContain('0.3.0');
    expect(out).toContain('2m 5s'); // 125s
    expect(out).toContain('3000');
    expect(out).toContain('enabled');
    expect(out).toContain('Listening at:  http://127.0.0.1:3000');
    expect(out).toContain('Listening at:  http://192.168.1.10:3000');
    expect(out).toContain('Routerly service status'); // ROUT-921: sentence case title
  });

  it('omits version/uptime when system/info fails', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockRejectedValueOnce(new Error('unreachable')) // system/info catch → null
      .mockResolvedValueOnce({ port: 8080, host: '127.0.0.1', dashboardEnabled: false, logLevel: 'warn' })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    const out = lines.join('\n');
    expect(out).toContain('8080');
    expect(out).not.toContain('Version:');
  });

  it('exits 1 on API error (settings fails)', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    // system/info resolves, settings rejects
    mockApi
      .mockResolvedValueOnce({ version: '0.3.0', uptimeSeconds: 0, nodeVersion: 'v22' })
      .mockRejectedValueOnce(new Error('settings error'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('status')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('settings error'));
  });

  it('shows dashboard disabled when dashboardEnabled is false', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockResolvedValueOnce(null as unknown as never) // system/info returns null
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: false, logLevel: 'info' })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    expect(lines.join('\n')).toContain('disabled');
  });

  it('prints usage retention policy when configured', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 30, maxSizeMb: 500 } })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    const out = lines.join('\n');
    expect(out).toContain('30d');
    expect(out).toContain('500MB');
  });

  it('prints "not configured" when usageRetention is absent', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info' })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    expect(lines.join('\n')).toContain('not configured');
  });

  it('prints "not configured" when usageRetention sub-fields are both absent', async () => {
    mockGetCurrentAccount.mockResolvedValue(account);
    mockApi
      .mockResolvedValueOnce(null as unknown as never)
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: {} })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('status');
    expect(lines.join('\n')).toContain('not configured');
  });
});

// ── service configure ──────────────────────────────────────────────────────────

describe('service configure', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints usage hint when no options provided', async () => {
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('configure');
    expect(lines.join(' ')).toContain('No settings provided');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends PUT with port and host', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--port', '8080', '--host', '0.0.0.0');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ port: 8080, host: '0.0.0.0' }));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('updated'));
  });

  it('sends PUT with dashboard=false when --dashboard false', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--dashboard', 'false');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ dashboardEnabled: false }));
  });

  it('sends PUT with dashboard=true when --dashboard true', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--dashboard', 'true');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ dashboardEnabled: true }));
  });

  it('sends PUT with logLevel', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--log-level', 'debug');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ logLevel: 'debug' }));
  });

  it('rejects an invalid --log-level with exit 1 and no API call (ROUT-354)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', '--log-level', 'verbose')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends PUT with metricsEnabled=true when --metrics true', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--metrics', 'true');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ metricsEnabled: true }));
  });

  it('sends PUT with metricsEnabled=false when --metrics false', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--metrics', 'false');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ metricsEnabled: false }));
  });

  it('sends prometheusAuthToken when --metrics-token provided', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--metrics-token', 'mysecret');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ prometheusAuthToken: 'mysecret' }));
  });

  it('sends empty prometheusAuthToken when --metrics-token is empty string (server removes it)', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--metrics-token', '');
    const call = mockApi.mock.calls[0];
    const patch = call![2] as Record<string, unknown>;
    expect(patch['prometheusAuthToken']).toBe('');
  });

  it('sends publicUrl when --public-url provided', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--public-url', 'https://routerly.example.com');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ publicUrl: 'https://routerly.example.com' }));
  });

  it('sends requireMfa=true when --require-mfa true', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--require-mfa', 'true');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ requireMfa: true }));
  });

  it('sends requireMfa=false when --require-mfa false', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--require-mfa', 'false');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ requireMfa: false }));
  });

  it('rejects a non-boolean --require-mfa without calling the API', async () => {
    await expect(run('configure', '--require-mfa', 'maybe')).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends traceContentRetentionHours (ROUT-439) and rejects a non-integer', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--trace-content-retention-hours', '6');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', { traceContentRetentionHours: 6 });
    mockApi.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run('configure', '--trace-content-retention-hours', 'abc')).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends usageRetention.maxAgeDays after fetching current settings, when --usage-retention-days provided alone', async () => {
    mockApi
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxSizeMb: 500 } }) // GET /api/settings
      .mockResolvedValueOnce(undefined); // PUT
    await run('configure', '--usage-retention-days', '30');
    expect(mockApi).toHaveBeenNthCalledWith(1, 'GET', '/api/settings');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/settings', expect.objectContaining({
      usageRetention: { maxSizeMb: 500, maxAgeDays: 30 },
    }));
  });

  it('sends usageRetention.maxSizeMb after fetching current settings, when --usage-retention-max-mb provided alone', async () => {
    mockApi
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 30 } }) // GET
      .mockResolvedValueOnce(undefined); // PUT
    await run('configure', '--usage-retention-max-mb', '500');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/settings', expect.objectContaining({
      usageRetention: { maxAgeDays: 30, maxSizeMb: 500 },
    }));
  });

  it('sends both usageRetention sub-fields when both flags provided', async () => {
    mockApi
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info' }) // GET, no existing policy
      .mockResolvedValueOnce(undefined); // PUT
    await run('configure', '--usage-retention-days', '7', '--usage-retention-max-mb', '100');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/settings', expect.objectContaining({
      usageRetention: { maxAgeDays: 7, maxSizeMb: 100 },
    }));
  });

  it('clears maxAgeDays and keeps maxSizeMb when --usage-retention-days is empty string', async () => {
    mockApi
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 30, maxSizeMb: 500 } }) // GET
      .mockResolvedValueOnce(undefined); // PUT
    await run('configure', '--usage-retention-days', '');
    const call = mockApi.mock.calls[1];
    const patch = call![2] as { usageRetention: Record<string, unknown> };
    expect(patch.usageRetention).toEqual({ maxSizeMb: 500 });
    expect(patch.usageRetention.maxAgeDays).toBeUndefined();
  });

  it('clears maxSizeMb and keeps maxAgeDays when --usage-retention-max-mb is empty string', async () => {
    mockApi
      .mockResolvedValueOnce({ port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 30, maxSizeMb: 500 } }) // GET
      .mockResolvedValueOnce(undefined); // PUT
    await run('configure', '--usage-retention-max-mb', '');
    const call = mockApi.mock.calls[1];
    const patch = call![2] as { usageRetention: Record<string, unknown> };
    expect(patch.usageRetention).toEqual({ maxAgeDays: 30 });
    expect(patch.usageRetention.maxSizeMb).toBeUndefined();
  });

  it.each([
    ['--usage-retention-max-mb', '1.5'],
    ['--usage-retention-max-mb', 'abc'],
    ['--usage-retention-max-mb', '0'],
    ['--usage-retention-days', '30.5'],
    ['--usage-retention-days', '-3'],
  ])('rejects %s %s with exit 1 and no API call', async (flag, value) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', flag, value)).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('positive integer'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('does not call GET /api/settings when no usage-retention flags are provided', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    await run('configure', '--port', '8080');
    expect(mockApi).toHaveBeenCalledTimes(1);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', expect.objectContaining({ port: 8080 }));
  });

  it('exits 1 with admin-required message on 401', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(401, 'Unauthorized'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', '--port', '8080')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Admin'));
  });

  it('exits 1 with generic error on non-401 ApiError', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(500, 'Internal error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', '--port', '8080')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Internal error'));
  });

  it('exits 1 with generic error on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('network failure'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', '--port', '8080')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network failure'));
  });
});

// ── service health ─────────────────────────────────────────────────────────────

describe('service health', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  const healthData = [
    { modelId: 'gpt-4', provider: 'openai', status: 'healthy' as const, errorRate: 0.01, p95LatencyMs: 340, requestsLastHour: 120, lastSuccessAt: '2026-07-08T10:00:00.000Z' },
    { modelId: 'claude-3', provider: 'anthropic', status: 'degraded' as const },
    { modelId: 'llama-3', provider: 'ollama', status: 'unavailable' as const },
  ];

  it('renders a table with provider health data', async () => {
    mockApi.mockResolvedValueOnce({ providers: healthData });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health');
    const out = lines.join('\n');
    expect(out).toContain('gpt-4');
    expect(out).toContain('openai');
    expect(out).toContain('healthy');
    expect(out).toContain('degraded');
    expect(out).toContain('unavailable');
  });

  it('shows the tool error rate, and "no data" when the model had no requests with tools (ROUT-1128)', async () => {
    mockApi.mockResolvedValueOnce({ providers: [
      { modelId: 'gpt-4', provider: 'openai', status: 'healthy' as const, errorRate: 0, toolRequests: { total: 8, errors: 1, errorRate: 0.125, status: 'degraded' } },
      { modelId: 'claude-3', provider: 'anthropic', status: 'healthy' as const, errorRate: 0, toolRequests: null },
    ] });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health');
    const out = lines.join('\n');
    expect(out).toContain('Tool error rate');
    expect(out).toContain('12.5%');
    expect(out).toContain('no data');
  });

  it('keeps toolRequests in --json output', async () => {
    mockApi.mockResolvedValueOnce({ providers: [
      { modelId: 'gpt-4', provider: 'openai', status: 'healthy' as const, toolRequests: null },
    ] });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health', '--json');
    expect(JSON.parse(lines.join('\n'))[0].toolRequests).toBeNull();
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValueOnce({ providers: healthData });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health', '--json');
    const parsed = JSON.parse(lines.join('\n'));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].modelId).toBe('gpt-4');
  });

  it('shows empty message when no health data', async () => {
    mockApi.mockResolvedValueOnce({ providers: [] });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health');
    expect(lines.join(' ')).toContain('No provider health data');
  });

  it('renders dash for missing optional fields', async () => {
    mockApi.mockResolvedValueOnce({ providers: [
      { modelId: 'gpt-4', provider: 'openai', status: 'healthy' as const },
      { modelId: 'ghost', provider: 'ollama', status: 'nodata' as const },
    ] });
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('health');
    // null-ish fields render as gray "—"
    expect(lines.join('\n')).toContain('gpt-4');
    // nodata (ROUT-838) renders as "no data", not as an error status
    expect(lines.join('\n')).toContain('no data');
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValueOnce(new Error('network error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('health')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network error'));
  });
});

// ── service metrics ────────────────────────────────────────────────────────────

describe('service metrics', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  const prometheusText = `# HELP routerly_requests_total Total requests
# TYPE routerly_requests_total counter
routerly_requests_total 42
routerly_tokens_total 1000

# a comment line
bad_line_no_space
metric_with_nan_value not_a_number
`;

  it('renders a table from Prometheus text format', async () => {
    mockRequireAccount.mockResolvedValue(account);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => prometheusText,
    }));
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('metrics');
    vi.unstubAllGlobals();
    const out = lines.join('\n');
    expect(out).toContain('routerly_requests_total');
    expect(out).toContain('42');
    expect(out).toContain('1000');
  });

  it('prints raw text with --raw flag', async () => {
    mockRequireAccount.mockResolvedValue(account);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => prometheusText,
    }));
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('metrics', '--raw');
    vi.unstubAllGlobals();
    expect(lines.join('\n')).toContain('routerly_requests_total counter');
  });

  it('sends --token as the Bearer instead of the account token', async () => {
    mockRequireAccount.mockResolvedValue(account);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => prometheusText });
    vi.stubGlobal('fetch', fetchMock);
    await run('metrics', '--raw', '--token', 'promtok');
    vi.unstubAllGlobals();
    expect(fetchMock.mock.calls[0]![1]).toEqual({ headers: { Authorization: 'Bearer promtok' } });
  });

  it('shows empty message when Prometheus text has no parseable metrics', async () => {
    mockRequireAccount.mockResolvedValue(account);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '# HELP foo bar\n# TYPE foo counter\n',
    }));
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('metrics');
    vi.unstubAllGlobals();
    expect(lines.join(' ')).toContain('No metrics available');
  });

  it('exits 1 when fetch response is not ok', async () => {
    mockRequireAccount.mockResolvedValue(account);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      statusText: 'Unauthorized',
    }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('metrics')).rejects.toThrow('exit');
    vi.unstubAllGlobals();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unauthorized'));
  });

  it('exits 1 when fetch throws', async () => {
    mockRequireAccount.mockResolvedValue(account);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('metrics')).rejects.toThrow('exit');
    vi.unstubAllGlobals();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
  });

  it('uses trailing-slash-stripped serverUrl for /metrics URL', async () => {
    mockRequireAccount.mockResolvedValue({ ...account, serverUrl: 'http://localhost:3000/' });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => 'metric_a 1\n' });
    vi.stubGlobal('fetch', fetchMock);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await run('metrics');
    vi.unstubAllGlobals();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/metrics',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer jwt-test' }) }),
    );
  });
});

// ── ROUT-1243: storage and sweep in status, confirmation of a stricter retention ──
const settingsBody = { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', usageRetention: { maxAgeDays: 30, maxSizeMb: 500 } };
const sweepBase = { running: false, lastStartedAt: '2026-12-07T11:42:00.000Z', lastFinishedAt: '2026-12-07T11:42:05.000Z', lastSuccessAt: '2026-12-07T11:42:05.000Z', lastError: null, removed: { usage: 120, activity: 4, traceContent: 30 } };
const storageBody = (sweep: unknown) => ({
  usage: { bytes: 13_002_342, records: 18_203, oldestAt: '2026-11-07T10:00:00.000Z' },
  activity: { bytes: 0, records: 0, oldestAt: null },
  retention: { usageRetention: { maxAgeDays: 30, maxSizeMb: 500 }, traceContentRetentionHours: 24 },
  sweep,
});

function statusApi(storage: unknown) {
  mockApi.mockImplementation(async (_m: string, path: string) => {
    if (path === '/api/system/info') return { version: '0.6.2', uptimeSeconds: 60, nodeVersion: 'v22' };
    if (path === '/api/settings') return settingsBody;
    if (path === '/api/models' || path === '/api/routers') return [];
    if (path === '/api/usage/storage') { if (storage instanceof Error) throw storage; return storage; }
    throw new Error(`unexpected ${path}`);
  });
}

describe('service status: storage and sweep (ROUT-1243)', () => {
  beforeEach(() => {
    mockGetCurrentAccount.mockResolvedValue(account);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  const text = () => vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n').replace(/\u001b\[[0-9;]*m/g, '');

  it('shows size, records and oldest of both files and the last successful round', async () => {
    statusApi(storageBody(sweepBase));
    await run('status');
    const out = text();
    expect(out).toContain('Usage history:  12.4 MB, 18,203 records, oldest 2026-11-07 10:00 UTC');
    expect(out).toContain('Activity log:   empty');
    expect(out).toContain('Retention sweep: last success 2026-12-07 11:42 UTC, removed 120 usage, 4 activity, 30 trace texts');
  });

  it('removed counts use the same thousands separator as the records (ROUT-1099)', async () => {
    statusApi(storageBody({ ...sweepBase, removed: { usage: 2662, activity: 1000, traceContent: 1 } }));
    await run('status');
    expect(text()).toContain('removed 2,662 usage, 1,000 activity, 1 trace text');
  });

  it('never run since the start', async () => {
    statusApi(storageBody(null));
    await run('status');
    expect(text()).toContain('Retention sweep: not run since the service started');
  });

  it('a round in progress', async () => {
    statusApi(storageBody({ ...sweepBase, running: true, lastFinishedAt: null, lastSuccessAt: null, removed: { usage: 0, activity: 0, traceContent: 0 } }));
    await run('status');
    expect(text()).toContain('Retention sweep: running (started 2026-12-07 11:42 UTC)');
  });

  it('the last error with its message, the removed records of that round and the last success', async () => {
    statusApi(storageBody({ ...sweepBase, lastSuccessAt: '2026-12-07T11:00:00.000Z', lastError: { at: '2026-12-07T11:43:00.000Z', message: "activity.ndjson: EACCES: permission denied, open 'activity.ndjson.tmp-1-2'" } }));
    await run('status');
    const out = text();
    expect(out).toContain("last error 2026-12-07 11:43 UTC: activity.ndjson: EACCES: permission denied, open 'activity.ndjson.tmp-1-2'");
    expect(out).toContain('removed 120 usage, 4 activity, 30 trace texts in that round');
    expect(out).toContain('last success 2026-12-07 11:00 UTC');
  });

  it('storage that cannot be read (403 or an older service) is "not available", not an error', async () => {
    statusApi(new ApiError(403, 'Forbidden'));
    await run('status');
    expect(text()).toContain('Storage:       not available');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('--json carries the storage and the retention', async () => {
    statusApi(storageBody(sweepBase));
    await run('status', '--json');
    const out = JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string);
    expect(out.storage.usage).toEqual({ bytes: 13_002_342, records: 18_203, oldestAt: '2026-11-07T10:00:00.000Z' });
    expect(out.storage.sweep.removed).toEqual({ usage: 120, activity: 4, traceContent: 30 });
    expect(out).toMatchObject({ server: 'http://localhost:3000', version: '0.6.2', port: 3000, usageRetention: { maxAgeDays: 30, maxSizeMb: 500 }, traceContentRetentionHours: 24, models: 0, routers: 0 });
  });

  it('--json with storage not available prints storage: null', async () => {
    statusApi(new ApiError(404, 'Not found'));
    await run('status', '--json');
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string).storage).toBeNull();
  });
});

describe('service configure: confirmation of a stricter retention (ROUT-1243)', () => {
  let tty: boolean | undefined;
  beforeEach(() => {
    tty = process.stdin.isTTY;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true }); vi.restoreAllMocks(); });
  const setTty = (v: boolean) => Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true });
  const unconfirmed = () => new ApiError(422, 'This retention is stricter than the current one', 'data_loss_unconfirmed');
  const puts = () => mockApi.mock.calls.filter(c => c[0] === 'PUT').map(c => c[2]);

  function api422OnFirstPut() {
    let n = 0;
    mockApi.mockImplementation(async (m: string) => {
      if (m === 'GET') return settingsBody;
      if (n++ === 0) throw unconfirmed();
      return undefined;
    });
  }

  it('widening or any change that the service accepts asks nothing and sends no confirmation', async () => {
    mockApi.mockImplementation(async (m: string) => (m === 'GET' ? settingsBody : undefined));
    await run('configure', '--usage-retention-days', '60');
    expect(puts()).toEqual([{ usageRetention: { maxAgeDays: 60, maxSizeMb: 500 } }]);
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('--yes sends confirmDataLoss in the one and only PUT', async () => {
    mockApi.mockImplementation(async (m: string) => (m === 'GET' ? settingsBody : undefined));
    await run('configure', '--usage-retention-days', '7', '--yes');
    expect(puts()).toEqual([{ usageRetention: { maxAgeDays: 7, maxSizeMb: 500 }, confirmDataLoss: true }]);
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('in a terminal the 422 becomes a question, and yes repeats the PUT with the confirmation', async () => {
    setTty(true);
    api422OnFirstPut();
    mockAsk.mockResolvedValueOnce({ ok: true });
    await run('configure', '--usage-retention-days', '7');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('stricter'));
    expect(puts()).toEqual([
      { usageRetention: { maxAgeDays: 7, maxSizeMb: 500 } },
      { usageRetention: { maxAgeDays: 7, maxSizeMb: 500 }, confirmDataLoss: true },
    ]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('updated'));
  });

  it('answering no cancels and sends nothing more', async () => {
    setTty(true);
    api422OnFirstPut();
    mockAsk.mockResolvedValueOnce({ ok: false });
    await run('configure', '--usage-retention-days', '7');
    expect(console.log).toHaveBeenCalledWith('Cancelled.');
    expect(puts()).toHaveLength(1);
  });

  it('without a terminal it exits 1 and says to pass --yes', async () => {
    setTty(false);
    api422OnFirstPut();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('configure', '--usage-retention-days', '7')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(console.error).mock.calls.map(c => c.join(' ')).join('\n')).toContain('Pass --yes to confirm. Nothing was changed.');
    expect(puts()).toHaveLength(1);
    expect(mockAsk).not.toHaveBeenCalled();
  });
});
