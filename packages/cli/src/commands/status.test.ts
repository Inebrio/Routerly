import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockGetCurrentAccount } = vi.hoisted(() => ({
  mockGetCurrentAccount: vi.fn(),
}));

vi.mock('../api.js', () => ({
  api: vi.fn(),
  trySilentRefresh: vi.fn(async (a: unknown) => a),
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
  getCurrentAccount: mockGetCurrentAccount,
  getHomeInfo: () => ({ home: '/tmp/h', overridden: true }),
}));

import { api, ApiError, trySilentRefresh } from '../api.js';
import { makeStatusCommand } from './status.js';

const mockApi = vi.mocked(api);

const baseAccount = {
  alias: 'home',
  serverUrl: 'http://localhost:3000',
  email: 'admin@example.com',
  token: 'tok',
  expiresAt: Date.now() + 3_600_000,
  role: 'admin',
};

const expiredAccount = {
  ...baseAccount,
  expiresAt: Date.now() - 1000,
};

function makeCmd() {
  return makeStatusCommand();
}

afterEach(() => vi.clearAllMocks());

// ── --json output ─────────────────────────────────────────────────────────────

describe('status --json', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('outputs loggedIn:false when no account', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(null);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out).toMatchObject({ loggedIn: false });
  });

  it('includes account and service info when logged in and token valid', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    // Promise.all: info, settings, models, routers
    mockApi
      .mockResolvedValueOnce({ version: '1.2.3', uptimeSeconds: 3661, nodeVersion: 'v22.0.0', host: '0.0.0.0', port: 3000 })
      .mockResolvedValueOnce({ host: '0.0.0.0', port: 3000, dashboardEnabled: true, logLevel: 'info' })
      .mockResolvedValueOnce([{}, {}])
      .mockResolvedValueOnce([{}, {}, {}]);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.loggedIn).toBe(true);
    expect(out.account.alias).toBe('home');
    expect(out.account.tokenValid).toBe(true);
    expect(out.service.reachable).toBe(true);
    expect(out.service.version).toBe('1.2.3');
    expect(out.service.modelCount).toBe(2);
    expect(out.service.routerCount).toBe(3);
    expect(out.service.dashboardUrl).toBe('http://localhost:3000/dashboard/');
  });

  it('sets service.reachable:false when info call fails', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockRejectedValueOnce(new Error('no info'))  // info
      .mockResolvedValueOnce({ host: '0.0.0.0', port: 3000, dashboardEnabled: false, logLevel: 'debug' })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.service.reachable).toBe(false);
    expect(out.service.version).toBeNull();
    expect(out.service.dashboardUrl).toBeNull();
    expect(out.service.listeningAddr).toBeNull();
  });

  it('reports the effective port from the service, not settings.json (ROUT-421)', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 1, host: '0.0.0.0', port: 3099 })
      .mockResolvedValueOnce({ host: '0.0.0.0', port: 3000, dashboardEnabled: true, logLevel: 'info' })
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    expect(JSON.parse(lines.join('\n')).service.listeningAddr).toBe('0.0.0.0:3099');
  });

  it('sets service.reachable:false when expired token (no API calls)', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(expiredAccount);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.loggedIn).toBe(true);
    expect(out.account.tokenValid).toBe(false);
    expect(out.service).toBeNull();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('handles all API calls failing gracefully (each resolved to null)', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    // Each call rejects but is caught by .catch(() => null) → all null
    mockApi
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockRejectedValueOnce(new Error('c'))
      .mockRejectedValueOnce(new Error('d'));

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.service.reachable).toBe(false);
    expect(out.service.modelCount).toBeNull();
    expect(out.service.routerCount).toBeNull();
  });

  it('outer catch fires when api throws synchronously in JSON mode', async () => {
    // Synchronous throw bypasses .catch() on the returned promise because
    // the throw happens before api() returns a promise — triggers the outer catch (line 72).
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi.mockImplementation(() => { throw new Error('sync-boom'); });

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    // outer catch sets service = { reachable: false }
    expect(out.service).toMatchObject({ reachable: false });
  });

  it('sets dashboardUrl null when dashboardEnabled is false', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 10 })
      .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'info' })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.service.dashboardUrl).toBeNull();
  });

  it('ROUT-633 reports publicUrl in JSON and text only when set', async () => {
    for (const [publicUrl, json] of [['https://r.example.com', true], [undefined, true], ['https://r.example.com', false]] as const) {
      mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
      mockApi
        .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 10 })
        .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'info', publicUrl })
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      const lines: string[] = [];
      vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
      await makeCmd().parseAsync(['node', 'status', ...(json ? ['--json'] : [])]);
      const out = lines.join('\n');
      if (json) expect(JSON.parse(out).service.publicUrl).toBe(publicUrl ?? null);
      else expect(out).not.toContain('Public URL:');
    }
  });

  it('ROUT-1284 shows the effective gateway URL, its source and a loopback warning', async () => {
    const cases = [
      [{ baseUrl: 'https://r.example.com', baseUrlSource: 'publicUrl', baseUrlLoopback: false }, 'https://r.example.com (configured)', false],
      [{ baseUrl: 'http://127.0.0.1:3000/', baseUrlSource: 'request', baseUrlLoopback: true }, 'http://127.0.0.1:3000 (detected)', true],
    ] as const;
    for (const [res, line, warn] of cases) {
      for (const json of [false, true]) {
        mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
        mockApi
          .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 10 })
          .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'info' })
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce({ clients: [{ baseUrl: res.baseUrl }], baseUrlSource: res.baseUrlSource, baseUrlLoopback: res.baseUrlLoopback });
        const lines: string[] = [];
        vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
        await makeCmd().parseAsync(['node', 'status', ...(json ? ['--json'] : [])]);
        const out = lines.join('\n');
        if (json) {
          const svc = JSON.parse(out).service;
          expect(svc.gatewayUrl).toBe(res.baseUrl.replace(/\/$/, ''));
          expect(svc.gatewayUrlSource).toBe(res.baseUrlSource);
          expect(svc.gatewayUrlLoopback).toBe(res.baseUrlLoopback);
        } else {
          expect(out).toContain(`Gateway URL:   ${line}`);
          expect(out.includes('routerly service configure --public-url')).toBe(warn);
        }
      }
    }
  });

  it('ROUT-1284 gateway URL is unknown/null when /api/clients fails', async () => {
    for (const json of [false, true]) {
      mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
      mockApi
        .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 10 })
        .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'info' })
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new ApiError(500, 'boom'));
      const lines: string[] = [];
      vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
      await makeCmd().parseAsync(['node', 'status', ...(json ? ['--json'] : [])]);
      const out = lines.join('\n');
      if (json) expect(JSON.parse(out).service.gatewayUrl).toBeNull();
      else expect(out).toContain('Gateway URL:   unknown');
    }
  });

  it('account.role is null when no role in account', async () => {
    const { role: _, ...noRoleAccount } = baseAccount;
    mockGetCurrentAccount.mockResolvedValueOnce(noRoleAccount);
    mockApi
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out.account.role).toBeNull();
  });
});

// ── human-readable output ─────────────────────────────────────────────────────

describe('status (human-readable)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows not-logged-in when no account', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(null);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('not logged in');
  });

  it('shows active home even when not logged in', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(null);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    const out = lines.join('\n');
    expect(out).toContain('/tmp/h');
    expect(out).toContain('not logged in');
  });

  it('shows expired message when token is expired', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(expiredAccount);
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    const out = lines.join('\n');
    expect(out).toContain('expired');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('RLY-630 still shows the session when it cannot be renewed because the account file cannot be saved', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(expiredAccount);
    vi.mocked(trySilentRefresh).mockRejectedValueOnce(new Error('Cannot save the file. Nothing was changed.'));
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('admin@example.com');
    expect(lines.join('\n')).toContain('expired');
    expect(lines.join('\n')).not.toContain('auth login');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Cannot save'));
  });

  it('shows full account and service info', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '2.0.0', uptimeSeconds: 7200, nodeVersion: 'v22.0.0', host: '127.0.0.1', port: 8080 })
      .mockResolvedValueOnce({ host: '127.0.0.1', port: 8080, dashboardEnabled: true, logLevel: 'warn' })
      .mockResolvedValueOnce([{}, {}])
      .mockResolvedValueOnce([{}]);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    const out = lines.join('\n');
    expect(out).toContain('home');
    expect(out).toContain('2.0.0');
    expect(out).toContain('127.0.0.1:8080');
    expect(out).toContain('/dashboard/');
    expect(out).toContain('warn');
    expect(out).toContain('2');  // models count
    expect(out).toContain('1');  // routers count
  });

  it('shows dashboard disabled when dashboardEnabled is false', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 60 })
      .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'debug' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('disabled');
  });

  it('shows unreachable when info call returns null', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockRejectedValueOnce(new Error('refused'))  // info → null via catch()
      .mockRejectedValueOnce(new Error('refused'))
      .mockRejectedValueOnce(new Error('refused'))
      .mockRejectedValueOnce(new Error('refused'));

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('no — server did not respond');
  });

  it('shows unauthorized when outer try-catch sees a 401 ApiError', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    // Make Promise.all itself reject (not caught internally) — simulate by
    // having all individual catches pass and then the outer block throw 401.
    // The .catch(() => null) on each call means Promise.all never rejects;
    // to hit the outer catch we need to make api() throw before .catch.
    // Use an implementation that throws synchronously.
    mockApi.mockImplementation(() => { throw new ApiError(401, 'unauthorized'); });

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('unauthorized');
  });

  it('shows error message when outer catch sees a non-401 error', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi.mockImplementation(() => { throw new Error('boom'); });

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('boom');
  });

  it('shows role in account line when role is present', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce({ ...baseAccount, role: 'viewer' });
    mockApi
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'));

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('viewer');
  });

  it('omits role from account line when role is absent', async () => {
    // Covers the `account.role ? ... : ''` false branch on line 94
    const { role: _, ...noRoleAccount } = baseAccount;
    mockGetCurrentAccount.mockResolvedValueOnce(noRoleAccount);
    mockApi
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'))
      .mockRejectedValueOnce(new Error('x'));

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    const out = lines.join('\n');
    expect(out).toContain('home');
    expect(out).not.toContain('role:');
  });

  it('shows uptime in minutes+seconds format', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 90 }) // 1m 30s
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toMatch(/1m \d+s/);
  });

  it('shows uptime in seconds when less than one minute', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 45 })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    expect(lines.join('\n')).toContain('45s');
  });

  it('shows models and routers count only when not null', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(baseAccount);
    mockApi
      .mockResolvedValueOnce({ version: '1.0.0', uptimeSeconds: 5 })
      .mockResolvedValueOnce({ dashboardEnabled: false, logLevel: 'info' })
      .mockResolvedValueOnce(null)   // models → null
      .mockResolvedValueOnce(null);  // routers → null

    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'status']);
    const out = lines.join('\n');
    expect(out).not.toContain('Models:');
    expect(out).not.toContain('Routers:');
  });
});
