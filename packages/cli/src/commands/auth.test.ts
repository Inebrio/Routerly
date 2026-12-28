import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// ── hoisted mocks ─────────────────────────────────────────────────────────────

const {
  mockApiWith,
  mockApi,
  mockListAccounts,
  mockGetCurrentAccount,
  mockGetAccount,
  mockSaveAccount,
  mockRemoveAccount,
  mockRenameAccount,
  mockSwitchAccount,
  mockGetDefaultServiceUrl,
  mockApplyRefresh,
  mockAssertSavable,
} = vi.hoisted(() => ({
  mockApiWith: vi.fn(),
  mockApi: vi.fn(),
  mockListAccounts: vi.fn(),
  mockGetCurrentAccount: vi.fn(),
  mockGetAccount: vi.fn(),
  mockSaveAccount: vi.fn(),
  mockRemoveAccount: vi.fn(),
  mockRenameAccount: vi.fn(),
  mockSwitchAccount: vi.fn(),
  mockGetDefaultServiceUrl: vi.fn(),
  mockApplyRefresh: vi.fn(),
  mockAssertSavable: vi.fn(),
}));

vi.mock('../api.js', () => ({
  apiWith: mockApiWith,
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
  listAccounts: mockListAccounts,
  getCurrentAccount: mockGetCurrentAccount,
  getAccount: mockGetAccount,
  saveAccount: mockSaveAccount,
  removeAccount: mockRemoveAccount,
  renameAccount: mockRenameAccount,
  switchAccount: mockSwitchAccount,
  getDefaultServiceUrl: mockGetDefaultServiceUrl,
  getHomeInfo: () => ({ home: '/tmp/h', overridden: true }),
  applyRefresh: mockApplyRefresh,
  assertSavable: mockAssertSavable,
  newerSession: vi.fn(async () => null),
  assertAccountFile: vi.fn(async () => {}),
  CliConfigError: class CliConfigError extends Error {},
}));

import { makeAuthCommand } from './auth.js';
import { ApiError } from '../api.js';
import { CliConfigError } from '../store.js';

afterEach(() => vi.clearAllMocks());

// ── helpers ───────────────────────────────────────────────────────────────────

function makeCmd() {
  const cmd = makeAuthCommand();
  cmd.exitOverride();
  return cmd;
}

/** Build a minimal valid JWT-like token with exp payload (base64url). */
function makeToken(expMs: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: expMs })).toString('base64url');
  return `${payload}.sig`;
}

const futureExp = Date.now() + 3_600_000;

const baseAccount = {
  alias: 'default',
  serverUrl: 'http://localhost:3000',
  email: 'admin@example.com',
  token: makeToken(futureExp),
  expiresAt: futureExp,
  role: 'admin',
  refreshToken: 'rt-abc',
};

// ── auth login ────────────────────────────────────────────────────────────────

describe('auth login', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetDefaultServiceUrl.mockResolvedValue(null);
    mockSaveAccount.mockImplementation(async (entry: { alias: string }) => entry.alias);
  });

  it('--token: validates via /api/me and saves the account with the token expiry', async () => {
    const exp = '2027-03-01T00:00:00.000Z';
    mockApiWith.mockResolvedValueOnce({ id: 'u1', email: 'ci@example.com', roleId: 'admin', tokenExpiresAt: exp });

    await makeCmd().parseAsync(['node', 'auth', 'login', '--url', 'http://svc:3000', '--token', 'sk-rt-api-raw']);

    expect(mockApiWith).toHaveBeenCalledWith(expect.objectContaining({ token: 'sk-rt-api-raw' }), 'GET', '/api/me');
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({
      alias: 'ci-token', serverUrl: 'http://svc:3000', token: 'sk-rt-api-raw', expiresAt: new Date(exp).getTime(),
    }));
  });

  it('--token: invalid token exits 1 and saves nothing', async () => {
    mockApiWith.mockRejectedValueOnce(new ApiError(401, 'Invalid or expired API token'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'auth', 'login', '--token', 'sk-rt-api-bad'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockSaveAccount).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it('first-ever login: saves as "default" alias', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });
    vi.doMock('inquirer', () => ({ default: { prompt: vi.fn() } }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'default' }), { keepExisting: true });
    vi.doUnmock('inquirer');
  });

  it('second login with new email: uses email-base as alias', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, alias: 'default', email: 'other@example.com' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u2', email: 'alice@example.com', role: 'viewer' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'alice@example.com',
      '--password', 'secret',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'alice' }), { keepExisting: true });
  });

  it('login with --alias flag uses that alias', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
      '--alias', 'work',
    ]);

    // The alias asked for is used also for the first account (ROUT-1051)
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'work' }), { keepExisting: true });
    expect(mockSwitchAccount).toHaveBeenCalledWith('work');
  });

  it('activates and prints the alias the store gave when the asked one was taken meanwhile', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({ token: makeToken(futureExp), user: { id: 'u1', email: 'admin@example.com', role: 'admin' } });
    mockSaveAccount.mockResolvedValue('default-2');
    await makeCmd().parseAsync(['node', 'auth', 'login', '--email', 'admin@example.com', '--password', 's']);
    expect(mockSwitchAccount).toHaveBeenCalledWith('default-2');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"default-2"'));
  });

  it('a file that cannot be saved is said as such, not as an unreachable server', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({ token: makeToken(futureExp), user: { id: 'u1', email: 'admin@example.com', role: 'admin' } });
    mockSaveAccount.mockRejectedValue(new CliConfigError('Cannot save /x/config.json (EACCES). Nothing was changed.'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'auth', 'login', '--email', 'admin@example.com', '--password', 's'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Login failed: Cannot save'));
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('Cannot reach'));
    exit.mockRestore();
  });

  it('new email with non-conflicting --alias uses that alias', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'other@x.com', alias: 'default' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u2', email: 'new@x.com', role: 'viewer' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'new@x.com',
      '--password', 'p',
      '--alias', 'staging',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'staging' }), { keepExisting: true });
  });

  it('new email with conflicting --alias: prompts overwrite/add', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'other@x.com', alias: 'staging' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u2', email: 'new@x.com', role: 'viewer' },
    });

    // First inquirer import in login for alias conflict prompt
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // alias conflict → overwrite
          .mockResolvedValueOnce({ action: 'overwrite' }),
      },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'new@x.com',
      '--password', 'p',
      '--alias', 'staging',
      '--overwrite',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'staging' }), { keepExisting: false });
    vi.doUnmock('inquirer');
  });

  it('scripted login (--email + --password) never prompts and fails on duplicate email without --overwrite', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'admin@example.com', alias: 'work' }]);
    mockApiWith.mockResolvedValueOnce({ token: makeToken(futureExp), user: { id: 'u1', email: 'admin@example.com', role: 'admin' } });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'auth', 'login', '--email', 'admin@example.com', '--password', 's'])).rejects.toThrow('exit');
    expect(mockSaveAccount).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('scripted login activates the new alias', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'other@x.com', alias: 'staging' }]);
    mockApiWith.mockResolvedValueOnce({ token: makeToken(futureExp), user: { id: 'u2', email: 'new@x.com', role: 'viewer' } });
    await makeCmd().parseAsync(['node', 'auth', 'login', '--email', 'new@x.com', '--password', 'p', '--alias', 'prod']);
    expect(mockSwitchAccount).toHaveBeenCalledWith('prod');
  });

  it('new email with conflicting --alias: add generates next-free alias', async () => {
    mockListAccounts.mockResolvedValue([
      { ...baseAccount, email: 'other@x.com', alias: 'staging' },
    ]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u2', email: 'new@x.com', role: 'viewer' },
    });

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ password: 'secret' }).mockResolvedValueOnce({ action: 'add' }),
      },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'new@x.com',
      '--alias', 'staging',
    ]);

    // staging taken → staging-2
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'staging-2' }), { keepExisting: true });
    vi.doUnmock('inquirer');
  });

  it('same email already exists: overwrite keeps existing alias', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'admin@example.com', alias: 'work' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // first call: alias conflict prompt (same email) → overwrite
          .mockResolvedValueOnce({ action: 'overwrite' }),
      },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
      '--overwrite',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'work' }), { keepExisting: false });
    vi.doUnmock('inquirer');
  });

  it('same email already exists: add generates new alias', async () => {
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'admin@example.com', alias: 'admin' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ password: 'secret' })
          .mockResolvedValueOnce({ action: 'add' }),
      },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
    ]);

    // emailBase='admin' is taken → 'admin-2'
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'admin-2' }), { keepExisting: true });
    vi.doUnmock('inquirer');
  });

  it('stores refreshToken when returned', async () => {
    mockListAccounts.mockResolvedValue([]);
    const token = makeToken(futureExp);
    mockApiWith.mockResolvedValueOnce({
      token,
      refreshToken: 'rt-xyz',
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
    ]);

    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'rt-xyz' }), { keepExisting: true });
  });

  it('omits refreshToken when not returned', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
    ]);

    const saved = mockSaveAccount.mock.calls[0]![0] as Record<string, unknown>;
    expect(saved).not.toHaveProperty('refreshToken');
  });

  it('decodes exp from token payload', async () => {
    mockListAccounts.mockResolvedValue([]);
    const exp = Math.floor((Date.now() + 7200_000) / 1000); // 2h ahead in seconds
    const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
    mockApiWith.mockResolvedValueOnce({
      token: `${payload}.sig`,
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
    ]);

    const saved = mockSaveAccount.mock.calls[0]![0] as { expiresAt: number };
    expect(saved.expiresAt).toBe(exp);
  });

  it('falls back to 24h expiry when token payload unparseable', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: 'invalid.token',
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });
    const before = Date.now();

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--password', 'secret',
    ]);

    const saved = mockSaveAccount.mock.calls[0]![0] as { expiresAt: number };
    // Should be approximately 24h ahead
    expect(saved.expiresAt).toBeGreaterThan(before + 23 * 3600_000);
    expect(saved.expiresAt).toBeLessThan(before + 25 * 3600_000);
  });

  it('prompts for email and password when not provided', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    const promptMock = vi.fn()
      .mockResolvedValueOnce({ email: 'admin@example.com', password: 'secret' });

    vi.doMock('inquirer', () => ({ default: { prompt: promptMock } }));

    await makeCmd().parseAsync(['node', 'auth', 'login']);

    expect(promptMock).toHaveBeenCalled();
    expect(mockApiWith).toHaveBeenCalledWith(
      expect.anything(), 'POST', '/api/auth/login',
      expect.objectContaining({ email: 'admin@example.com', password: 'secret' }),
    );
    vi.doUnmock('inquirer');
  });

  it('prompts only for password when --email is provided', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    const promptMock = vi.fn().mockResolvedValueOnce({ password: 'secret' });
    vi.doMock('inquirer', () => ({ default: { prompt: promptMock } }));

    await makeCmd().parseAsync(['node', 'auth', 'login', '--email', 'admin@example.com']);

    // The questions array should only contain the password question
    const questions = promptMock.mock.calls[0]![0] as Array<{ name: string }>;
    expect(questions.every((q) => q.name !== 'email')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('same email + add + free opts.alias: uses opts.alias directly', async () => {
    // sameEmail branch → action='add' → opts.alias provided and not in existing set
    mockListAccounts.mockResolvedValue([{ ...baseAccount, email: 'admin@example.com', alias: 'work' }]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ password: 'secret' })
          // same-email conflict → add as new
          .mockResolvedValueOnce({ action: 'add' }),
      },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'admin@example.com',
      '--alias', 'home',
    ]);

    // 'home' not in existing set ('work') → used directly
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'home' }), { keepExisting: true });
    vi.doUnmock('inquirer');
  });

  it('prompts only for email when --password is provided', async () => {
    // Covers the (!password ? [...] : []) false branch and the (if (!email)) true branch
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'admin@example.com', role: 'admin' },
    });

    const promptMock = vi.fn().mockResolvedValueOnce({ email: 'admin@example.com' });
    vi.doMock('inquirer', () => ({ default: { prompt: promptMock } }));

    await makeCmd().parseAsync(['node', 'auth', 'login', '--password', 'secret']);

    // Only email question should be in the prompt array
    const questions = promptMock.mock.calls[0]![0] as Array<{ name: string }>;
    expect(questions.every((q) => q.name !== 'password')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('handles 2FA challenge', async () => {
    mockListAccounts.mockResolvedValue([]);
    // First API call returns 2FA challenge
    mockApiWith
      .mockResolvedValueOnce({ requiresTotp: true, userId: 'u1', token: '', user: { id: 'u1', email: 'a@b.com', role: 'viewer' } })
      // Second call (verify) returns real token
      .mockResolvedValueOnce({
        token: makeToken(futureExp),
        user: { id: 'u1', email: 'a@b.com', role: 'viewer' },
      });

    // inquirer prompt twice: first for email/password (skipped - provided), then for TOTP
    vi.doMock('inquirer', () => ({
      default: { prompt: vi.fn().mockResolvedValueOnce({ totpCode: '123456' }) },
    }));

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'a@b.com',
      '--password', 'p',
    ]);

    expect(mockApiWith).toHaveBeenCalledWith(
      expect.anything(), 'POST', '/api/auth/2fa/verify',
      { userId: 'u1', token: '123456' },
    );
    expect(mockSaveAccount).toHaveBeenCalled();
    vi.doUnmock('inquirer');
  });

  it('uses --url flag as server URL', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'a@b.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--url', 'http://prod.example.com/',
      '--email', 'a@b.com',
      '--password', 'p',
    ]);

    const savedAccount = mockSaveAccount.mock.calls[0]![0] as { serverUrl: string };
    expect(savedAccount.serverUrl).toBe('http://prod.example.com');
  });

  it('uses getDefaultServiceUrl when no --url given', async () => {
    mockGetDefaultServiceUrl.mockResolvedValue('http://default-server.com');
    mockListAccounts.mockResolvedValue([]);
    mockApiWith.mockResolvedValueOnce({
      token: makeToken(futureExp),
      user: { id: 'u1', email: 'a@b.com', role: 'admin' },
    });

    await makeCmd().parseAsync([
      'node', 'auth', 'login',
      '--email', 'a@b.com',
      '--password', 'p',
    ]);

    const savedAccount = mockSaveAccount.mock.calls[0]![0] as { serverUrl: string };
    expect(savedAccount.serverUrl).toBe('http://default-server.com');
  });

  it('exits 1 on ApiError (wrong credentials)', async () => {
    mockApiWith.mockRejectedValueOnce(new ApiError(401, 'Invalid credentials'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(
      makeCmd().parseAsync([
        'node', 'auth', 'login',
        '--email', 'a@b.com',
        '--password', 'wrong',
      ])
    ).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid credentials'));
  });

  it('exits 1 on network error', async () => {
    mockApiWith.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(
      makeCmd().parseAsync([
        'node', 'auth', 'login',
        '--email', 'a@b.com',
        '--password', 'p',
      ])
    ).rejects.toThrow('exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
  });
});

// ── auth refresh ──────────────────────────────────────────────────────────────

describe('auth refresh', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('refreshes token for current account', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(true);

    const newToken = makeToken(futureExp + 3600_000);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: newToken }), { status: 200 }),
    );

    await makeCmd().parseAsync(['node', 'auth', 'refresh']);

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/auth/refresh',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mockApplyRefresh).toHaveBeenCalledWith(
      'rt-abc',
      expect.objectContaining({ token: newToken }),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('refreshed'));
    fetchMock.mockRestore();
  });

  it('does not spend the refresh token when the account file cannot be saved', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockAssertSavable.mockRejectedValueOnce(new Error('Cannot save /tmp/h/cli/config.json (EACCES). Nothing was changed.'));
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Cannot save'));
    fetchMock.mockRestore();
  });

  it('does not claim a save for an account removed meanwhile', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(false);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: makeToken(futureExp) }), { status: 200 }),
    );
    await makeCmd().parseAsync(['node', 'auth', 'refresh']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('nothing was saved'));
    fetchMock.mockRestore();
  });

  it('prints the sentence of a refused refresh, not its code', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'config_busy', message: 'The configuration is busy: try again', params: {} }), { status: 503 }),
    );
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('The configuration is busy: try again'));
    fetchMock.mockRestore();
  });

  it('saves the rotated refresh token', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(true);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: makeToken(futureExp), refreshToken: 'rt-rotated' }), { status: 200 }),
    );
    await makeCmd().parseAsync(['node', 'auth', 'refresh']);
    expect(mockApplyRefresh).toHaveBeenCalledWith('rt-abc', expect.objectContaining({ refreshToken: 'rt-rotated' }));
    fetchMock.mockRestore();
  });

  it('refreshes token for named account via alias arg', async () => {
    mockGetAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(true);

    const newToken = makeToken(futureExp);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: newToken }), { status: 200 }),
    );

    await makeCmd().parseAsync(['node', 'auth', 'refresh', 'default']);

    expect(mockGetAccount).toHaveBeenCalledWith('default');
    expect(mockApplyRefresh).toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it('decodes exp from refreshed token', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(true);

    const exp = Math.floor((Date.now() + 7200_000) / 1000);
    const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: `${payload}.sig` }), { status: 200 }),
    );

    await makeCmd().parseAsync(['node', 'auth', 'refresh']);

    const saved = mockApplyRefresh.mock.calls[0]![1] as { expiresAt: number };
    expect(saved.expiresAt).toBe(exp);
    fetchMock.mockRestore();
  });

  it('falls back to 1h expiry on bad token payload', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApplyRefresh.mockResolvedValue(true);
    const before = Date.now();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'bad.token' }), { status: 200 }),
    );

    await makeCmd().parseAsync(['node', 'auth', 'refresh']);

    const saved = mockApplyRefresh.mock.calls[0]![1] as { expiresAt: number };
    expect(saved.expiresAt).toBeGreaterThan(before + 59 * 60_000);
    expect(saved.expiresAt).toBeLessThan(before + 61 * 60_000);
    fetchMock.mockRestore();
  });

  it('exits 1 when not logged in (no current account)', async () => {
    mockGetCurrentAccount.mockResolvedValue(null);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Not logged in'));
  });

  it('exits 1 when named alias not found', async () => {
    mockGetAccount.mockResolvedValue(null);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh', 'missing'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"missing"'));
  });

  it('exits 1 when account has no refresh token', async () => {
    mockGetCurrentAccount.mockResolvedValue({ ...baseAccount, refreshToken: undefined });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No refresh token'));
  });

  it('exits 1 and shows "revoked" on 401 response', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 }),
    );
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('revoked'));
    fetchMock.mockRestore();
  });

  it('exits 1 with generic error on non-401 failure (with body.error)', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'server error' }), { status: 500 }),
    );
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
    fetchMock.mockRestore();
  });

  it('uses statusText when refresh error body has no error field', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    // Response with non-ok status but no parseable error field → falls back to statusText
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('not json', { status: 503, statusText: 'Service Unavailable' }),
    );
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Service Unavailable'));
    fetchMock.mockRestore();
  });

  it('exits 1 on network exception', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(makeCmd().parseAsync(['node', 'auth', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    fetchMock.mockRestore();
  });
});

// ── auth logout ───────────────────────────────────────────────────────────────

describe('auth logout', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('logs out current account', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockRemoveAccount.mockResolvedValue(true);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'logout']);
    expect(mockRemoveAccount).toHaveBeenCalledWith('default');
    expect(lines.join('\n')).toContain('Logged out');
  });

  it('logs out named account by alias', async () => {
    mockRemoveAccount.mockResolvedValue(true);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'logout', 'staging']);
    expect(mockRemoveAccount).toHaveBeenCalledWith('staging');
    expect(lines.join('\n')).toContain('staging');
  });

  it('exits 1 when no current account and no alias given', async () => {
    mockGetCurrentAccount.mockResolvedValue(null);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'logout'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No account'));
  });

  it('exits 1 when account not found by alias', async () => {
    mockRemoveAccount.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'logout', 'ghost'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"ghost"'));
  });
});

// ── auth ps ───────────────────────────────────────────────────────────────────

describe('auth ps', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints table of accounts', async () => {
    mockListAccounts.mockResolvedValue([baseAccount]);
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    expect(lines.join('\n')).toContain('admin@example.com');
  });

  it('marks current account with *', async () => {
    mockListAccounts.mockResolvedValue([baseAccount]);
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    expect(lines.join('\n')).toContain('*');
  });

  it('shows expired label for expired account', async () => {
    const expiredAccount = { ...baseAccount, expiresAt: Date.now() - 1000 };
    mockListAccounts.mockResolvedValue([expiredAccount]);
    mockGetCurrentAccount.mockResolvedValue(expiredAccount);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    expect(lines.join('\n')).toContain('expired');
  });

  it('shows dash for missing role', async () => {
    const noRole = { ...baseAccount, role: undefined };
    mockListAccounts.mockResolvedValue([noRole]);
    mockGetCurrentAccount.mockResolvedValue(noRole);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    expect(lines.join('\n')).toContain('—');
  });

  it('shows empty state message when no accounts', async () => {
    mockListAccounts.mockResolvedValue([]);
    mockGetCurrentAccount.mockResolvedValue(null);
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No accounts'));
  });

  it('renders account not marked as current (not active)', async () => {
    mockListAccounts.mockResolvedValue([baseAccount]);
    mockGetCurrentAccount.mockResolvedValue({ ...baseAccount, alias: 'other' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'ps']);
    // no * because it's not the current account
    expect(lines.join('\n')).toContain('admin@example.com');
  });
});

// ── auth switch ───────────────────────────────────────────────────────────────

describe('auth switch', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('switches to existing account', async () => {
    mockSwitchAccount.mockResolvedValue(true);
    mockGetAccount.mockResolvedValue(baseAccount);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'switch', 'default']);
    expect(mockSwitchAccount).toHaveBeenCalledWith('default');
    expect(lines.join('\n')).toContain('Switched');
  });

  it('exits 1 when account not found', async () => {
    mockSwitchAccount.mockResolvedValue(false);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'switch', 'ghost'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"ghost"'));
  });
});

// ── auth rename ───────────────────────────────────────────────────────────────

describe('auth rename', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('renames an existing account', async () => {
    mockRenameAccount.mockResolvedValue('ok');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'rename', 'default', 'work']);
    expect(mockRenameAccount).toHaveBeenCalledWith('default', 'work');
    expect(lines.join('\n')).toContain('renamed');
  });

  it('exits 1 when old alias not found', async () => {
    mockRenameAccount.mockResolvedValue('not_found');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'rename', 'ghost', 'new'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"ghost"'));
  });

  it('exits 1 when new alias conflicts', async () => {
    mockRenameAccount.mockResolvedValue('conflict');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'rename', 'old', 'taken'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"taken"'));
  });
});

// ── auth whoami ───────────────────────────────────────────────────────────────

describe('auth whoami', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints email and role from server', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockResolvedValueOnce({ id: 'u1', email: 'admin@example.com', roleId: 'admin' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/me');
    expect(lines.join('\n')).toContain('admin@example.com');
    expect(lines.join('\n')).toContain('admin');
  });

  it('prints server and account info', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockResolvedValueOnce({ id: 'u1', email: 'admin@example.com', roleId: 'admin' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami']);
    expect(lines.join('\n')).toContain('http://localhost:3000');
    expect(lines.join('\n')).toContain('default');
  });

  it('prints "Not logged in" when no account', async () => {
    mockGetCurrentAccount.mockResolvedValue(null);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami']);
    expect(lines.join('\n')).toContain('Not logged in');
  });

  it('shows active home when not logged in', async () => {
    mockGetCurrentAccount.mockResolvedValueOnce(null);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami']);
    expect(lines.join('\n')).toContain('/tmp/h');
  });

  it('--json prints machine-readable output with language', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockResolvedValueOnce({ id: 'u1', email: 'admin@example.com', roleId: 'admin', language: 'it' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami', '--json']);
    const out = JSON.parse(lines.join('\n'));
    expect(out).toMatchObject({ id: 'u1', email: 'admin@example.com', roleId: 'admin', language: 'it', serverUrl: 'http://localhost:3000' });
  });

  it('--json prints null language when unset', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockResolvedValueOnce({ id: 'u1', email: 'admin@example.com', roleId: 'admin' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'auth', 'whoami', '--json']);
    expect(JSON.parse(lines.join('\n')).language).toBeNull();
  });

  it('--json exits 1 on stderr when not logged in', async () => {
    mockGetCurrentAccount.mockResolvedValue(null);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'whoami', '--json'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Not logged in'));
  });

  it('exits 1 with "Session expired" on 401', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockRejectedValueOnce(new ApiError(401, 'Unauthorized'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'whoami'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('expired'));
  });

  it('exits 1 with generic error on other failures', async () => {
    mockGetCurrentAccount.mockResolvedValue(baseAccount);
    mockApi.mockRejectedValueOnce(new Error('network failure'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'auth', 'whoami'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network failure'));
  });
});

describe('auth login --sso on an LDAP system (ROUT-825)', () => {
  const config = { providers: [{ id: 'dir', label: 'Directory', type: 'ldap' }] };
  const session = { token: makeToken(futureExp), refreshToken: 'rt', user: { id: 'u', email: 'ann@corp.test', role: 'viewer' } };
  const tty = process.stdin.isTTY;
  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); mockGetDefaultServiceUrl.mockResolvedValue(null); process.stdin.isTTY = false; });
  afterEach(() => { process.stdin.isTTY = tty; });

  it('sends user name and password and saves the session', async () => {
    mockApiWith.mockResolvedValueOnce(config).mockResolvedValueOnce(session);
    await makeCmd().parseAsync(['node', 'auth', 'login', '--sso', '--username', 'ann', '--password', 'pw']);
    expect(mockApiWith.mock.calls[1]!.slice(1)).toEqual(['POST', '/api/auth/sso/login', { provider: 'dir', username: 'ann', password: 'pw' }]);
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'ann', email: 'ann@corp.test', refreshToken: 'rt' }));
  });

  it('--device on a directory system is refused: the password is typed here, no browser is needed', async () => {
    mockApiWith.mockResolvedValueOnce(config);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'auth', 'login', '--sso', '--device', '--provider', 'dir', '--username', 'ann', '--password', 'pw'])).rejects.toThrow('exit');
    expect(vi.mocked(console.error).mock.calls.join(' ')).toContain('--device is not needed');
    expect(mockApiWith).toHaveBeenCalledTimes(1);
    exit.mockRestore();
  });

  it('without a terminal and without the values exits 1 with the options to pass', async () => {
    mockApiWith.mockResolvedValueOnce(config);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'auth', 'login', '--sso'])).rejects.toThrow('exit');
    expect(vi.mocked(console.error).mock.calls.join(' ')).toContain('--username');
    expect(mockSaveAccount).not.toHaveBeenCalled();
    exit.mockRestore();
  });
});

// ── auth login --sso --device (ROUT-827) ──────────────────────────────────────

describe('auth login --sso --device', () => {
  const lines: string[] = [];
  const systems = (...on: boolean[]) => ({ providers: on.map((deviceLogin, i) => ({ id: `p${i}`, label: `P${i}`, deviceLogin })) });
  const start = { deviceCode: 'secret-code', userCode: 'BCDF-GHJK', verificationUri: 'http://localhost:3000/dashboard/login?device', expiresIn: 600, interval: 0 };
  const run = (...a: string[]) => makeCmd().parseAsync(['node', 'auth', 'login', '--url', 'http://svc:3000', ...a]);
  const exit = () => vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

  beforeEach(() => {
    lines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); });
    mockGetDefaultServiceUrl.mockResolvedValue(null);
    mockSaveAccount.mockResolvedValue(undefined);
  });

  it('shows address and code, then saves the account like --sso; only systems that allow it count', async () => {
    mockApiWith.mockResolvedValueOnce(systems(false, true)).mockResolvedValueOnce(start)
      .mockResolvedValueOnce({ token: makeToken(futureExp), refreshToken: 'rt', user: { id: 'u', email: 'ann@corp.test', role: 'viewer' } });
    await run('--sso', '--device');
    expect(mockApiWith.mock.calls[1]![3]).toMatchObject({ provider: 'p1' });
    expect(mockSaveAccount).toHaveBeenCalledWith(expect.objectContaining({ alias: 'ann', email: 'ann@corp.test', role: 'viewer', refreshToken: 'rt', expiresAt: futureExp }));
    expect(mockSwitchAccount).toHaveBeenCalledWith('ann');
    const text = lines.join('\n');
    expect(text).toContain('BCDF-GHJK');
    expect(text).toContain('dashboard/login?device');
    expect(text).toContain('--public-url');
    expect(text).not.toContain('secret-code');
  });

  it('no system allows it: says where to turn it on and exits 1', async () => {
    exit();
    mockApiWith.mockResolvedValueOnce(systems(false));
    await expect(run('--sso', '--device')).rejects.toThrow('exit');
    expect(lines.join('\n')).toContain('--device-login on');
    expect(mockSaveAccount).not.toHaveBeenCalled();
  });

  it('--provider of a system that is off: server message plus the way to turn it on', async () => {
    exit();
    mockApiWith.mockRejectedValueOnce(Object.assign(new ApiError(422, 'turned off'), { code: 'sso_device_login_off' }));
    await expect(run('--sso', '--device', '--provider', 'p0')).rejects.toThrow('exit');
    expect(lines.join('\n')).toMatch(/turned off.*--device-login on/);
  });

  it('--device without --sso is an error', async () => {
    exit();
    await expect(run('--device')).rejects.toThrow('exit');
    expect(lines.join('\n')).toContain('--device works only with --sso');
    expect(mockApiWith).not.toHaveBeenCalled();
  });
});
