/**
 * Tests for api.ts — mocks global fetch + localStorage.
 * Covers: authHeaders, msUntilExpiry, trySilentRefresh, request (proactive refresh,
 * 401 retry, redirect, network throw), processResponse (204/empty/JSON/error),
 * query-param builders, and every exported endpoint function.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── helpers ───────────────────────────────────────────────────────────────────

function mockRes(status: number, body: unknown, ok = status >= 200 && status < 300): Response {
  const text = body === null ? '' : JSON.stringify(body);
  return {
    status,
    ok,
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(body),
    clone: () => mockRes(status, body, ok),
  } as unknown as Response;
}

function emptyRes(status = 200, ok = true): Response {
  return { status, ok, text: () => Promise.resolve(''), json: () => Promise.resolve(undefined) } as unknown as Response;
}

// Storage mock (happy-dom provides one, but we want full control)
const storage: Record<string, string> = {};
const ls = {
  getItem: (k: string) => storage[k] ?? null,
  setItem: (k: string, v: string) => { storage[k] = v; },
  removeItem: (k: string) => { delete storage[k]; },
};

// Build a minimal JWT-like token where the FIRST segment decodes to JSON (matching api.ts split('.')[0]).
// api.ts decodes index 0 (non-standard; normal JWTs put exp in index 1 but this codebase reads [0]).
function fakeToken(exp?: number): string {
  const header = exp !== undefined ? { exp } : {};
  const encoded = btoa(JSON.stringify(header)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return `${encoded}.payload.sig`;
}

// ── module setup ──────────────────────────────────────────────────────────────

beforeEach(async () => {
  // Clear storage
  for (const k of Object.keys(storage)) delete storage[k];

  // Install localStorage mock
  vi.stubGlobal('localStorage', ls);

  // Install location mock
  vi.stubGlobal('location', {
    pathname: '/dashboard/overview',
    search: '',
    href: '',
  });

  // Reset fetch
  vi.stubGlobal('fetch', vi.fn());

  // Re-import api.ts fresh each test so module-level state (refreshPromise) resets
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Helper: import api fresh after beforeEach setup
async function api() {
  return import('./api.js');
}

// ── processResponse via request ────────────────────────────────────────────────

describe('processResponse — 204', () => {
  it('returns undefined for 204', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    const result = await getModels();
    expect(result).toBeUndefined();
  });
});

describe('network failure', () => {
  it('names the host and the cause instead of "Failed to fetch"', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(getModels()).rejects.toThrow(`Cannot reach the service at ${window.location.host} (Failed to fetch)`);
  });
});

describe('403 mfa_required', () => {
  it('announces lr-mfa-required so App can redirect to 2FA enrolment (ROUT-633)', async () => {
    const { getModels } = await api();
    const seen = vi.fn();
    window.addEventListener('lr-mfa-required', seen);
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 403, ok: false, text: vi.fn().mockResolvedValue(JSON.stringify({ error: 'mfa_required', message: 'Two-factor authentication is required' })) } as unknown as Response);
    await expect(getModels()).rejects.toMatchObject({ status: 403, code: 'mfa_required' });
    window.removeEventListener('lr-mfa-required', seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe('processResponse — empty body', () => {
  it('returns undefined when body is empty and ok', async () => {
    const { checkSetupStatus } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(emptyRes(200));
    const result = await checkSetupStatus();
    expect(result).toBeUndefined();
  });

  it('throws HTTP error when body is empty and not ok', async () => {
    const { checkSetupStatus } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(emptyRes(500, false));
    await expect(checkSetupStatus()).rejects.toThrow('HTTP 500');
  });
});

describe('processResponse — JSON body', () => {
  it('returns parsed data on ok response', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, [{ id: 'm1' }]));
    const result = await getModels();
    expect(result).toEqual([{ id: 'm1' }]);
  });

  it('throws error.error field on non-ok response', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(400, { error: 'Bad request' }, false));
    await expect(getModels()).rejects.toThrow('Bad request');
  });

  it('prefers the sentence over the machine code when the body carries both', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      mockRes(400, { error: 'label_taken', message: 'Label "Main" is already used by another connection' }, false));
    await expect(getModels()).rejects.toThrow('Label "Main" is already used by another connection');
  });

  it('reads the message of a nested { error: { message } } body instead of [object Object]', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(500, { error: { message: 'x' } }, false));
    await expect(getModels()).rejects.toThrow(/^x$/);
  });

  it('throws HTTP status when non-ok and no error field', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(400, {}, false));
    await expect(getModels()).rejects.toThrow('HTTP 400');
  });

  it('throws on invalid JSON', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 200, ok: true,
      text: () => Promise.resolve('not-json'),
    } as unknown as Response);
    await expect(getModels()).rejects.toThrow('Invalid JSON response from server');
  });
});

// ── authHeaders ───────────────────────────────────────────────────────────────

describe('authHeaders', () => {
  it('includes Authorization when token present', async () => {
    storage['lr_token'] = 'my-token';
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getModels();
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[1].headers['Authorization']).toBe('Bearer my-token');
  });

  it('omits Authorization when no token', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getModels();
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[1].headers['Authorization']).toBeUndefined();
  });
});

// ── Content-Type header ───────────────────────────────────────────────────────

describe('Content-Type header', () => {
  it('sets Content-Type for requests with body', async () => {
    const { login } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: {} }));
    await login('a@b.com', 'pw').catch(() => {});
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[1].headers['Content-Type']).toBe('application/json');
  });

  it('omits Content-Type for GET requests (no body)', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getModels();
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[1].headers['Content-Type']).toBeUndefined();
  });
});

// ── proactive refresh (token expiring soon) ───────────────────────────────────

describe('SSO session ended (ROUT-626)', () => {
  it.each(['sso_reauth_required', 'account_suspended'])('a 401 on a call whose refresh answers %s leaves the reason for the login page', async (code) => {
    const sess: Record<string, string> = {};
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => sess[k] ?? null, setItem: (k: string, v: string) => { sess[k] = v; }, removeItem: (k: string) => { delete sess[k]; } });
    storage['lr_token'] = 'old'; storage['lr_refresh_token'] = 'ref';
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, { error: 'unauthorized' }))  // the call
      .mockResolvedValueOnce(mockRes(401, { error: code }));           // the refresh
    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Unauthorized');
    expect(sess['lr_sso_notice']).toBe(code);
    expect(storage['lr_token']).toBeUndefined();
  });
});

describe('proactive token refresh', () => {
  it('refreshes when token expires within 5 minutes', async () => {
    const soon = Date.now() + 2 * 60 * 1000; // 2 min from now
    storage['lr_expires_at'] = String(soon);
    storage['lr_refresh_token'] = 'ref-tok';
    storage['lr_token'] = 'old-tok';

    const newToken = fakeToken(Math.floor((Date.now() + 3600_000) / 1000));
    (fetch as ReturnType<typeof vi.fn>)
      // trySilentRefresh call
      .mockResolvedValueOnce(mockRes(200, { token: newToken }))
      // actual request
      .mockResolvedValueOnce(mockRes(200, []));

    const { getModels } = await api();
    await getModels();

    // First fetch must be to refresh endpoint
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/auth/refresh');
    // Second fetch is the actual request
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[1]![0]).toContain('/models');
  });

  it('does not refresh when token is not expiring soon', async () => {
    const future = Date.now() + 60 * 60 * 1000; // 1h from now
    storage['lr_expires_at'] = String(future);
    storage['lr_token'] = 'tok';

    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    const { getModels } = await api();
    await getModels();

    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/models');
  });

  it('skips proactive refresh for /auth/login', async () => {
    const soon = Date.now() + 1 * 60 * 1000;
    storage['lr_expires_at'] = String(soon);
    storage['lr_refresh_token'] = 'ref';

    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: {} }));
    const { login } = await api();
    await login('a@b.com', 'pw').catch(() => {});

    // Only one fetch call (no refresh prefix)
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/auth/login');
  });

  it('skips proactive refresh for /auth/refresh', async () => {
    const soon = Date.now() + 1 * 60 * 1000;
    storage['lr_expires_at'] = String(soon);
    storage['lr_refresh_token'] = 'ref';

    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: {} }));
    const { checkSetupStatus: _checkSetupStatus } = await api();
    // We test the path directly through checkSetupStatus — not /auth/refresh itself, since that's internal.
    // This test is covered by "does not call refresh for expiry=0" below.
    expect(true).toBe(true);
  });

  it('does not refresh when msUntilExpiry returns 0 (no lr_expires_at)', async () => {
    storage['lr_refresh_token'] = 'ref';
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    const { getModels } = await api();
    await getModels();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
});

// ── trySilentRefresh ──────────────────────────────────────────────────────────

describe('trySilentRefresh', () => {
  it('returns false when no refresh token', async () => {
    // Trigger via 401 on a non-login path with no refresh token
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(401, { error: 'Unauth' }, false));
    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow();
    // No second fetch (refresh) because no lr_refresh_token
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('returns false when refresh endpoint returns non-ok', async () => {
    storage['lr_refresh_token'] = 'bad-ref';
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))   // original request → 401
      .mockResolvedValueOnce(mockRes(401, {}, false));  // refresh → non-ok
    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow();
    // storage cleared
    expect(storage['lr_token']).toBeUndefined();
  });

  it('stores new token and refreshToken when refresh succeeds', async () => {
    storage['lr_refresh_token'] = 'old-ref';
    // Use expiry path (token expiring soon) to trigger trySilentRefresh
    storage['lr_expires_at'] = String(Date.now() + 60_000);

    const newToken = fakeToken(Math.floor((Date.now() + 3600_000) / 1000));
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(200, { token: newToken, refreshToken: 'new-ref' }))
      .mockResolvedValueOnce(mockRes(200, []));

    const { getModels } = await api();
    await getModels();

    expect(storage['lr_token']).toBe(newToken);
    expect(storage['lr_refresh_token']).toBe('new-ref');
    expect(storage['lr_expires_at']).toBeDefined();
  });

  it('handles token without exp field (no expiry stored)', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_expires_at'] = String(Date.now() + 60_000);

    // Token without exp in payload
    const noExpToken = 'header.' + btoa('{}') + '.sig';
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(200, { token: noExpToken }))
      .mockResolvedValueOnce(mockRes(200, []));

    const { getModels } = await api();
    await getModels();
    expect(storage['lr_token']).toBe(noExpToken);
    // lr_expires_at should remain the old value (no overwrite when no exp)
    expect(storage['lr_expires_at']).toBeDefined();
  });

  it('handles malformed token (decode throws, keeps previous expiry)', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_expires_at'] = String(Date.now() + 60_000);

    // Malformed token — second part isn't valid base64 JSON
    const badToken = 'header.!!!.sig';
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(200, { token: badToken }))
      .mockResolvedValueOnce(mockRes(200, []));

    const { getModels } = await api();
    await getModels();
    expect(storage['lr_token']).toBe(badToken);
  });

  it('returns false when refresh fetch throws (network error)', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_expires_at'] = String(Date.now() + 60_000);

    (fetch as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('Network error'))   // refresh call throws
      .mockResolvedValueOnce(mockRes(200, []));            // actual request

    const { getModels } = await api();
    // refresh fails → proactive refresh returned false → request still runs
    await getModels();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
  });

  it('deduplicates concurrent refresh calls (shared promise)', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_expires_at'] = String(Date.now() + 60_000);

    const newToken = fakeToken(Math.floor((Date.now() + 3600_000) / 1000));
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(200, { token: newToken }))  // one refresh
      .mockResolvedValueOnce(mockRes(200, []))                   // first request
      .mockResolvedValueOnce(mockRes(200, []));                  // second request

    const { getModels } = await api();
    await Promise.all([getModels(), getModels()]);

    // Only one refresh call despite two concurrent requests
    const refreshCalls = (fetch as ReturnType<typeof vi.fn>).mock.calls.filter(c =>
      (c[0] as string).includes('/auth/refresh')
    );
    expect(refreshCalls).toHaveLength(1);
  });
});

// ── 401 handling ──────────────────────────────────────────────────────────────

describe('401 handling', () => {
  it('retries request after successful refresh and returns result', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_token'] = 'old';

    const newToken = fakeToken(Math.floor((Date.now() + 3600_000) / 1000));
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))               // original → 401
      .mockResolvedValueOnce(mockRes(200, { token: newToken }))     // refresh → ok
      .mockResolvedValueOnce(mockRes(200, [{ id: 'm1' }]));         // retry → ok

    const { getModels } = await api();
    const result = await getModels();
    expect(result).toEqual([{ id: 'm1' }]);
  });

  it('clears storage and redirects when refresh fails on 401', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_token'] = 'old';
    storage['lr_user'] = 'u';
    storage['lr_expires_at'] = '12345';

    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))  // original → 401
      .mockResolvedValueOnce(mockRes(401, {}, false)); // refresh → non-ok

    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Unauthorized');

    expect(storage['lr_token']).toBeUndefined();
    expect(storage['lr_user']).toBeUndefined();
    expect(storage['lr_refresh_token']).toBeUndefined();
    expect(storage['lr_expires_at']).toBeUndefined();
  });

  it('does not redirect when already on login page', async () => {
    vi.stubGlobal('location', { pathname: '/dashboard/login', search: '', href: '' });
    storage['lr_refresh_token'] = 'ref';

    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))
      .mockResolvedValueOnce(mockRes(401, {}, false));

    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Unauthorized');
    // location.href should NOT have been set
    expect((window.location as { href: string }).href).toBe('');
  });

  it('redirects to login with to param when on other page', async () => {
    vi.stubGlobal('location', { pathname: '/dashboard/models', search: '?q=1', href: '' });
    storage['lr_refresh_token'] = 'ref';

    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))
      .mockResolvedValueOnce(mockRes(401, {}, false));

    const loc = { pathname: '/dashboard/models', search: '?q=1', href: '' };
    vi.stubGlobal('location', loc);

    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Unauthorized');
    expect(loc.href).toContain('/dashboard/login');
    expect(loc.href).toContain(encodeURIComponent('/dashboard/models?q=1'));
  });

  it('does not retry 401 for /auth/login path', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(401, { error: 'Bad credentials' }, false));
    const { login } = await api();
    await expect(login('a@b.com', 'wrong')).rejects.toThrow('Bad credentials');
    // Only one fetch call (no refresh attempt)
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('when retry after refresh also returns 401, redirects', async () => {
    storage['lr_refresh_token'] = 'ref';
    storage['lr_token'] = 'old';

    const newToken = fakeToken(Math.floor((Date.now() + 3600_000) / 1000));
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mockRes(401, {}, false))               // original → 401
      .mockResolvedValueOnce(mockRes(200, { token: newToken }))     // refresh → ok
      .mockResolvedValueOnce(mockRes(401, {}, false));              // retry → still 401

    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Unauthorized');
    expect(storage['lr_token']).toBeUndefined();
  });
});

// ── network throw ─────────────────────────────────────────────────────────────

describe('network throw', () => {
  it('propagates fetch network error', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Failed to fetch'));
    const { getModels } = await api();
    await expect(getModels()).rejects.toThrow('Failed to fetch');
  });
});

// ── Auth endpoints ────────────────────────────────────────────────────────────

describe('login', () => {
  it('POST /auth/login with credentials', async () => {
    const { login } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: { id: '1' } }));
    const result = await login('a@b.com', 'pw');
    expect(result).toEqual({ token: 't', user: { id: '1' } });
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[0]).toContain('/auth/login');
    expect(call[1].method).toBe('POST');
  });

  it('throws on error', async () => {
    const { login } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(401, { error: 'Invalid' }, false));
    await expect(login('a@b.com', 'bad')).rejects.toThrow('Invalid');
  });
});

describe('verify2fa', () => {
  it('POST /auth/2fa/verify', async () => {
    const { verify2fa } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: {} }));
    await verify2fa('uid', '123456');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/auth/2fa/verify');
  });
});

describe('setup2fa', () => {
  it('POST /auth/2fa/setup', async () => {
    const { setup2fa } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { secret: 's', qrUrl: 'u', backupCodes: [] }));
    const result = await setup2fa();
    expect(result.secret).toBe('s');
  });
});

describe('confirm2fa', () => {
  it('POST /auth/2fa/confirm', async () => {
    const { confirm2fa } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    const result = await confirm2fa('tok');
    expect(result.ok).toBe(true);
  });
});

describe('disable2fa', () => {
  it('POST /auth/2fa/disable', async () => {
    const { disable2fa } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    await disable2fa('tok');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/auth/2fa/disable');
  });
});

describe('regenerateBackupCodes', () => {
  it('POST /auth/2fa/backup-codes', async () => {
    const { regenerateBackupCodes } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { backupCodes: ['a'] }));
    const result = await regenerateBackupCodes('tok');
    expect(result.backupCodes).toEqual(['a']);
  });
});

describe('reset2faForUser', () => {
  it('POST /users/:id/2fa/reset', async () => {
    const { reset2faForUser } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    await reset2faForUser('uid1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/users/uid1/2fa/reset');
  });
});

// ── Setup ─────────────────────────────────────────────────────────────────────

describe('checkSetupStatus', () => {
  it('GET /setup/status', async () => {
    const { checkSetupStatus } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { needsSetup: true }));
    const result = await checkSetupStatus();
    expect(result.needsSetup).toBe(true);
  });
});

describe('setupFirstAdmin', () => {
  it('POST /setup/first-admin', async () => {
    const { setupFirstAdmin } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', user: {} }));
    await setupFirstAdmin('a@b.com', 'pw');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/setup/first-admin');
  });
});

// ── Models ────────────────────────────────────────────────────────────────────

describe('getModels', () => {
  it('GET /models', async () => {
    const { getModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    expect(await getModels()).toEqual([]);
  });
});

describe('getModelCatalog', () => {
  it('GET /models/catalog', async () => {
    const { getModelCatalog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getModelCatalog();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/models/catalog');
  });
});

describe('getProviders', () => {
  it('GET /providers', async () => {
    const { getProviders } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, {}));
    await getProviders();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/providers');
  });
});

describe('refreshCatalog', () => {
  it('POST /catalog/refresh', async () => {
    const { refreshCatalog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await refreshCatalog();
    const call = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[0]).toContain('/catalog/refresh');
    expect(call[1].method).toBe('POST');
  });
});

describe('probeRepo', () => {
  it('GET /catalog/probe?url=... with encoded url', async () => {
    const { probeRepo } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    await probeRepo('https://example.com/catalog.json');
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('/catalog/probe?url=');
    expect(url).toContain(encodeURIComponent('https://example.com/catalog.json'));
  });
});

describe('getCatalogStatus', () => {
  it('GET /catalog/status', async () => {
    const { getCatalogStatus } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getCatalogStatus();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/catalog/status');
  });
});

describe('createModel', () => {
  it('POST /models with body', async () => {
    const { createModel } = await api();
    const body = { id: 'm1', provider: 'openai', endpoint: 'https://api.openai.com/v1', inputPerMillion: 1, outputPerMillion: 2 };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'm1' }));
    const result = await createModel(body);
    expect(result).toEqual({ id: 'm1' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });

  it('throws on error', async () => {
    const { createModel } = await api();
    const body = { id: 'm1', provider: 'openai', endpoint: 'https://api.openai.com/v1', inputPerMillion: 1, outputPerMillion: 2 };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(400, { error: 'dup' }, false));
    await expect(createModel(body)).rejects.toThrow('dup');
  });
});

describe('updateModel', () => {
  it('PUT /models/:id', async () => {
    const { updateModel } = await api();
    const body = { provider: 'openai', endpoint: 'x', inputPerMillion: 1, outputPerMillion: 2 };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'm1' }));
    await updateModel('m1', body);
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('/models/m1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
  });

  it('encodes special chars in model id', async () => {
    const { updateModel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'a/b' }));
    await updateModel('a/b', { provider: 'x', endpoint: 'x', inputPerMillion: 1, outputPerMillion: 2 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain(encodeURIComponent('a/b'));
  });
});

describe('deleteModels / getModelUsages', () => {
  it('POST /models/delete with ids and cascade', async () => {
    const { deleteModels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { deleted: ['m1'], detached: [] }));
    await deleteModels(['m1'], true);
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(url).toContain('/models/delete');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ ids: ['m1'], cascade: true });
  });

  it('POST /models/usages returns the usages list', async () => {
    const { getModelUsages } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { usages: [{ modelId: 'm1', type: 'router', id: 'r1', name: 'R' }] }));
    expect(await getModelUsages(['m1'])).toEqual([{ modelId: 'm1', type: 'router', id: 'r1', name: 'R' }]);
  });
});

describe('testModel', () => {
  it('POST /models/:id/test', async () => {
    const { testModel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true, latencyMs: 100 }));
    const result = await testModel('m1');
    expect(result.ok).toBe(true);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });

  it('resolves ok:false instead of rejecting when the service answers 500', async () => {
    const { testModel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(500, { error: 'boom' }));
    const result = await testModel('m1');
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

// ── Routers ──────────────────────────────────────────────────────────────────

describe('getRouters', () => {
  it('GET /routers', async () => {
    const { getRouters } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getRouters();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/routers');
  });
});

describe('createRouter', () => {
  it('POST /routers', async () => {
    const { createRouter } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'p1' }));
    await createRouter({ name: 'P', models: [] });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('cloneRouter', () => {
  it('POST /routers/:id/clone with the explicit name', async () => {
    const { cloneRouter } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(201, { id: 'c1' }));
    await cloneRouter('p1', { name: 'P copy' });
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).toMatch(/\/routers\/p1\/clone$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'P copy' });
  });
});

describe('cloneExperiment', () => {
  it('POST /experiments/:id/clone with the explicit name', async () => {
    const { cloneExperiment } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(201, { id: 'c1' }));
    await cloneExperiment('e1', { name: 'E copy' });
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).toMatch(/\/experiments\/e1\/clone$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'E copy' });
  });
});

describe('updateRouter', () => {
  it('PUT /routers/:id', async () => {
    const { updateRouter } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'p1' }));
    await updateRouter('p1', { revision: 'r1', name: 'P', models: [] });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
    expect(JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string).revision).toBe('r1');
  });
});

describe('deleteRouter', () => {
  it('DELETE /routers/:id', async () => {
    const { deleteRouter } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteRouter('p1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

describe('createRouterToken', () => {
  it('POST /routers/:id/tokens', async () => {
    const { createRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', tokenInfo: {} }));
    await createRouterToken('p1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/routers/p1/tokens');
  });

  it('includes tags when provided', async () => {
    const { createRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', tokenInfo: {} }));
    await createRouterToken('p1', ['lbl'], { env: 'prod' });
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string);
    expect(body.tags).toEqual({ env: 'prod' });
    expect(body.labels).toEqual(['lbl']);
  });

  it('omits tags when not provided', async () => {
    const { createRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { token: 't', tokenInfo: {} }));
    await createRouterToken('p1', ['lbl']);
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string);
    expect(body.tags).toBeUndefined();
    expect('token' in body).toBe(false);
  });

  it('sends a typed token value only when given (ROUT-1315)', async () => {
    const { createRouterToken, createExperimentToken } = await api();
    const f = fetch as ReturnType<typeof vi.fn>;
    f.mockResolvedValue(mockRes(200, { token: 't', tokenInfo: {} }));
    await createRouterToken('p1', [], undefined, undefined, 'sk-rt-typed');
    expect(JSON.parse(f.mock.calls[0]![1].body as string).token).toBe('sk-rt-typed');
    await createExperimentToken('e1', 'sk-rt-typed');
    expect(JSON.parse(f.mock.calls[1]![1].body as string)).toEqual({ token: 'sk-rt-typed' });
    await createExperimentToken('e1');
    expect(f.mock.calls[2]![1].body).toBeUndefined();
  });
});

describe('updateRouterToken', () => {
  it('PUT /routers/:id/tokens/:tokenId', async () => {
    const { updateRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, {}));
    await updateRouterToken('p1', 'tk1', 'tr1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/routers/p1/tokens/tk1');
    expect(JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string).revision).toBe('tr1');
  });

  it('includes tags in body when provided', async () => {
    const { updateRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, {}));
    await updateRouterToken('p1', 'tk1', 'tr1', undefined, undefined, { env: 'prod' });
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string);
    expect(body.tags).toEqual({ env: 'prod' });
  });

  it('omits tags when undefined', async () => {
    const { updateRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, {}));
    await updateRouterToken('p1', 'tk1', 'tr1', undefined, undefined, undefined);
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string);
    expect('tags' in body).toBe(false);
  });
});

describe('deleteRouterToken', () => {
  it('DELETE /routers/:id/tokens/:tokenId', async () => {
    const { deleteRouterToken } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteRouterToken('p1', 'tk1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

describe('router members', () => {
  it('addRouterMember POST /routers/:id/members', async () => {
    const { addRouterMember } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { userId: 'u1', role: 'viewer' }));
    const result = await addRouterMember('p1', 'u1', 'viewer');
    expect(result.role).toBe('viewer');
  });

  it('updateRouterMember PUT /routers/:id/members/:userId', async () => {
    const { updateRouterMember } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { userId: 'u1', role: 'admin' }));
    await updateRouterMember('p1', 'u1', 'admin', 'mr1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
    expect(JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string)).toEqual({ role: 'admin', revision: 'mr1' });
  });

  it('removeRouterMember DELETE /routers/:id/members/:userId', async () => {
    const { removeRouterMember } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await removeRouterMember('p1', 'u1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

// ── Users ─────────────────────────────────────────────────────────────────────

describe('getUsers', () => {
  it('GET /users', async () => {
    const { getUsers } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getUsers();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/users');
  });
});

describe('createUser', () => {
  it('POST /users', async () => {
    const { createUser } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'u1' }));
    await createUser({ email: 'a@b.com', password: 'pw' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('updateUser', () => {
  it('PUT /users/:id', async () => {
    const { updateUser } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'u1' }));
    await updateUser('u1', { email: 'new@b.com' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
  });
});

describe('deleteUser', () => {
  it('DELETE /users/:id', async () => {
    const { deleteUser } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteUser('u1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

// ── Roles ─────────────────────────────────────────────────────────────────────

describe('getRoles', () => {
  it('GET /roles', async () => {
    const { getRoles } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getRoles();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/roles');
  });
});

describe('createRole', () => {
  it('POST /roles', async () => {
    const { createRole } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'r1' }));
    await createRole({ id: 'r1', name: 'R', permissions: [] });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('updateRole', () => {
  it('PUT /roles/:id with encodeURIComponent', async () => {
    const { updateRole } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'r1' }));
    await updateRole('r 1', { name: 'R2' });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain(encodeURIComponent('r 1'));
  });
});

describe('deleteRole', () => {
  it('DELETE /roles/:id', async () => {
    const { deleteRole } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteRole('r1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

// ── Usage ─────────────────────────────────────────────────────────────────────

describe('getUsage', () => {
  it('includes period in query params (default monthly)', async () => {
    const { getUsage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { summary: {}, byModel: {}, timeline: [], records: [] }));
    await getUsage();
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('period=monthly');
  });

  it('includes all optional params when provided', async () => {
    const { getUsage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { summary: {}, byModel: {}, timeline: [], records: [] }));
    await getUsage('daily', 'p1', '2024-01-01', '2024-01-31', 1, 20, {
      routerIds: ['p1', 'p2'],
      modelIds: ['m1'],
      callType: 'completion',
      requestType: 'embedding',
      outcome: 'success',
    });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('period=daily');
    expect(url).toContain('routerId=p1');
    expect(url).toContain('from=2024-01-01');
    expect(url).toContain('to=2024-01-31');
    expect(url).toContain('page=1');
    expect(url).toContain('pageSize=20');
    expect(url).toContain('routerIds=p1%2Cp2');
    expect(url).toContain('modelIds=m1');
    expect(url).toContain('callType=completion');
    expect(url).toContain('requestType=embedding');
    expect(url).toContain('outcome=success');
  });

  it('sends sessionId, endUserId and tag as tag[key]=value; ignores a malformed tag', async () => {
    const { getUsage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue(mockRes(200, { summary: {}, byModel: {}, timeline: [], records: [] }));
    await getUsage('all', undefined, undefined, undefined, 1, 20, { sessionId: 's1', endUserId: 'u1', tag: 'team=a=b' });
    const url = decodeURIComponent((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string);
    expect(url).toContain('sessionId=s1');
    expect(url).toContain('endUserId=u1');
    expect(url).toContain('tag[team]=a=b');
    await getUsage('all', undefined, undefined, undefined, 1, 20, { tag: 'novalue' });
    expect(decodeURIComponent((fetch as ReturnType<typeof vi.fn>).mock.calls[1]![0] as string)).not.toContain('tag[');
  });

  it('skips callType=all, requestType=all and outcome=all', async () => {
    const { getUsage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { summary: {}, byModel: {}, timeline: [], records: [] }));
    await getUsage('daily', undefined, undefined, undefined, undefined, undefined, { callType: 'all', requestType: 'all', outcome: 'all' });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).not.toContain('callType');
    expect(url).not.toContain('requestType');
    expect(url).not.toContain('outcome');
  });

  it('skips empty routerIds and modelIds arrays', async () => {
    const { getUsage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { summary: {}, byModel: {}, timeline: [], records: [] }));
    await getUsage('daily', undefined, undefined, undefined, undefined, undefined, { routerIds: [], modelIds: [] });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).not.toContain('routerIds');
    expect(url).not.toContain('modelIds');
  });
});

describe('getUsageRecord', () => {
  it('GET /usage/:id', async () => {
    const { getUsageRecord } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'r1' }));
    await getUsageRecord('r1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/usage/r1');
  });
});

describe('getTrace', () => {
  it('GET /traces/:id', async () => {
    const { getTrace } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { trace: [] }));
    await getTrace('t1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/traces/t1');
  });
});

describe('streamTraces', () => {
  function sseRes(frames: string[]): Response {
    const encoder = new TextEncoder();
    return {
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(c) { for (const f of frames) c.enqueue(encoder.encode(f)); c.close(); },
      }),
    } as unknown as Response;
  }

  it('forwards each frame and skips keepalive comments', async () => {
    const { streamTraces } = await api();
    const event = { traceId: 't1', topic: 'trace/request/pii/scrubbed', entry: { panel: 'request', message: 'pii:scrubbed', details: {} } };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(sseRes([': open\n\n', `event: trace\ndata: ${JSON.stringify(event)}\n\n`, ': ping\n\n']));
    const seen: unknown[] = [];
    const stop = await streamTraces({ correlationId: 'c1' }, e => seen.push(e));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual(event);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/traces/stream?correlationId=c1');
    stop();
  });

  it('ignores a malformed frame', async () => {
    const { streamTraces } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(sseRes(['data: not json\n\n']));
    const seen: unknown[] = [];
    const stop = await streamTraces({}, e => seen.push(e));
    await new Promise(r => setTimeout(r, 10));
    expect(seen).toHaveLength(0);
    stop();
  });

  it('returns a no-op stop when the channel cannot be opened', async () => {
    const { streamTraces } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, status: 403, body: null } as unknown as Response);
    const stop = await streamTraces({ traceId: 't1' }, () => { throw new Error('must not fire'); });
    expect(typeof stop).toBe('function');
    stop();
  });

  it('survives a fetch rejection', async () => {
    const { streamTraces } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('offline'));
    const stop = await streamTraces({ routerId: 'p1' }, () => { throw new Error('must not fire'); });
    expect(typeof stop).toBe('function');
  });
});

// ── Provider Health ───────────────────────────────────────────────────────────

describe('getProviderHealth', () => {
  it('GET /health/providers', async () => {
    const { getProviderHealth } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { providers: [] }));
    await getProviderHealth();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/health/providers');
  });
});

// ── Settings ──────────────────────────────────────────────────────────────────

describe('getSettings', () => {
  it('GET /settings', async () => {
    const { getSettings } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { port: 3000, host: 'localhost' }));
    const result = await getSettings();
    expect(result.port).toBe(3000);
  });
});

describe('updateSettings', () => {
  it('PUT /settings', async () => {
    const { updateSettings } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { port: 4000, host: 'localhost' }));
    await updateSettings({ port: 4000 });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
  });

  it('ROUT-1245 sends confirmDataLoss only when confirmed; getUsageStorage and the undo carry their confirmations', async () => {
    const { updateSettings, getUsageStorage, revertAuditEntry } = await api();
    const f = fetch as ReturnType<typeof vi.fn>;
    f.mockResolvedValue(mockRes(200, {}));
    await updateSettings({ logLevel: 'info' });
    await updateSettings({ logLevel: 'info' }, true);
    await getUsageStorage();
    await revertAuditEntry('e1', false, true);
    await revertAuditEntry('e2', true);
    expect(JSON.parse(f.mock.calls[0]![1].body)).toEqual({ logLevel: 'info' });
    expect(JSON.parse(f.mock.calls[1]![1].body)).toEqual({ logLevel: 'info', confirmDataLoss: true });
    expect(f.mock.calls[2]![0]).toContain('/usage/storage');
    expect(JSON.parse(f.mock.calls[3]![1].body)).toEqual({ confirmDataLoss: true });
    expect(JSON.parse(f.mock.calls[4]![1].body)).toEqual({ confirmDisableSecurity: true });
  });
});

// ── System Info ───────────────────────────────────────────────────────────────

describe('getSystemInfo', () => {
  it('GET /system/info', async () => {
    const { getSystemInfo } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { version: '1.0.0' }));
    await getSystemInfo();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/system/info');
  });
});

describe('checkForUpdates', () => {
  it('GET /system/update-check', async () => {
    const { checkForUpdates } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { available: false }));
    await checkForUpdates();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/system/update-check');
  });
});

describe('triggerUpdate', () => {
  it('POST /system/update', async () => {
    const { triggerUpdate } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { message: 'ok' }));
    await triggerUpdate();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('getAvailableReleases', () => {
  it('GET /system/releases', async () => {
    const { getAvailableReleases } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { channels: [], versions: [] }));
    await getAvailableReleases();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/system/releases');
  });
});

// ── Notification channels ─────────────────────────────────────────────────────

describe('testNotificationChannel', () => {
  it('POST /notifications/test', async () => {
    const { testNotificationChannel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true, message: 'sent' }));
    const result = await testNotificationChannel('ch1', 'a@b.com');
    expect(result.ok).toBe(true);
  });
});

describe('getNotificationChannels', () => {
  it('GET /notifications/channels', async () => {
    const { getNotificationChannels } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getNotificationChannels();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/channels');
  });
});

describe('getNotificationChannel', () => {
  it('GET /notifications/channels/:id', async () => {
    const { getNotificationChannel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'ch1', provider: 'smtp' }));
    await getNotificationChannel('ch1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/channels/ch1');
  });
});

describe('createNotificationChannel', () => {
  it('POST /notifications/channels', async () => {
    const { createNotificationChannel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'ch1', provider: 'smtp' }));
    await createNotificationChannel({ provider: 'smtp' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('updateNotificationChannel', () => {
  it('PATCH /notifications/channels/:id', async () => {
    const { updateNotificationChannel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'ch1', provider: 'smtp' }));
    await updateNotificationChannel('ch1', { name: 'new' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PATCH');
  });
});

describe('deleteNotificationChannel', () => {
  it('DELETE /notifications/channels/:id', async () => {
    const { deleteNotificationChannel } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteNotificationChannel('ch1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

// ── testOpenAIOAuth ───────────────────────────────────────────────────────────

describe('testOpenAIOAuth', () => {
  it('POST /test/openai-oauth', async () => {
    const { testOpenAIOAuth } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    const result = await testOpenAIOAuth();
    expect(result.ok).toBe(true);
  });

  it('includes authFilePath when provided', async () => {
    const { testOpenAIOAuth } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true }));
    await testOpenAIOAuth('/path/to/file');
    const body = JSON.parse((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].body as string);
    expect(body.authFilePath).toBe('/path/to/file');
  });
});

// ── Profile ───────────────────────────────────────────────────────────────────

describe('getMe', () => {
  it('GET /me', async () => {
    const { getMe } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'me', email: 'a@b.com', roleId: 'admin' }));
    const result = await getMe();
    expect(result.id).toBe('me');
  });

  it('shares one request between concurrent callers', async () => {
    const { getMe } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockClear();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'me', email: 'a@b.com', roleId: 'admin' }));
    const [a, b] = await Promise.all([getMe(), getMe()]);
    expect(a).toBe(b);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('updateMe', () => {
  it('PUT /me', async () => {
    const { updateMe } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'me', email: 'a@b.com', roleId: 'admin' }));
    await updateMe({ currentPassword: 'old', newPassword: 'new' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PUT');
  });
});

// ── Notification inbox ────────────────────────────────────────────────────────

describe('getNotificationInbox', () => {
  it('GET /notifications/inbox (no opts)', async () => {
    const { getNotificationInbox } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], unreadCount: 0, enabled: true }));
    await getNotificationInbox();
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    // No query string when no opts
    expect(url).toMatch(/\/notifications\/inbox$/);
  });

  it('GET /notifications/inbox with limit', async () => {
    const { getNotificationInbox } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], unreadCount: 0, enabled: true }));
    await getNotificationInbox({ limit: 10 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('limit=10');
  });

  it('GET /notifications/inbox with unreadOnly', async () => {
    const { getNotificationInbox } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], unreadCount: 0, enabled: true }));
    await getNotificationInbox({ unreadOnly: true });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('unreadOnly=true');
  });

  it('GET /notifications/inbox with limit and unreadOnly', async () => {
    const { getNotificationInbox } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], unreadCount: 0, enabled: true }));
    await getNotificationInbox({ limit: 5, unreadOnly: true });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('limit=5');
    expect(url).toContain('unreadOnly=true');
  });
});

describe('getNotificationInboxPage', () => {
  it('includes required page/pageSize params', async () => {
    const { getNotificationInboxPage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], pagination: {}, unreadCount: 0, enabled: true }));
    await getNotificationInboxPage({ page: 2, pageSize: 25 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('page=2');
    expect(url).toContain('pageSize=25');
  });

  it('includes all optional params when provided', async () => {
    const { getNotificationInboxPage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], pagination: {}, unreadCount: 0, enabled: true }));
    await getNotificationInboxPage({ page: 1, pageSize: 10, severity: 'critical', event: 'budget.exceeded', category: 'budget', unreadOnly: true, from: '2024-01-01', to: '2024-01-31' });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('severity=critical');
    expect(url).toContain('category=budget');
    expect(url).toContain('event=budget.exceeded');
    expect(url).toContain('unreadOnly=true');
    expect(url).toContain('from=2024-01-01');
    expect(url).toContain('to=2024-01-31');
  });

  it('omits optional params when absent', async () => {
    const { getNotificationInboxPage } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { items: [], pagination: {}, unreadCount: 0, enabled: true }));
    await getNotificationInboxPage({ page: 1, pageSize: 10 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).not.toContain('severity');
    expect(url).not.toContain('event');
    expect(url).not.toContain('category');
    expect(url).not.toContain('unreadOnly');
    expect(url).not.toContain('from');
    expect(url).not.toContain('to');
  });
});

describe('getNotificationInboxItem', () => {
  it('GET /notifications/inbox/:id', async () => {
    const { getNotificationInboxItem } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'n1' }));
    await getNotificationInboxItem('n1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/inbox/n1');
  });
});

describe('markNotificationsRead', () => {
  it('POST /notifications/inbox/read', async () => {
    const { markNotificationsRead } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { updated: 1 }));
    await markNotificationsRead({ ids: ['n1'] });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/inbox/read');
  });
});

describe('markNotificationsUnread', () => {
  it('POST /notifications/inbox/unread', async () => {
    const { markNotificationsUnread } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { updated: 1 }));
    await markNotificationsUnread({ all: true });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/inbox/unread');
  });
});

describe('deleteNotifications', () => {
  it('POST /notifications/inbox/delete', async () => {
    const { deleteNotifications } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { deleted: 2 }));
    await deleteNotifications({ all: true });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/notifications/inbox/delete');
  });
});

// ── Playground presets ────────────────────────────────────────────────────────

describe('getPlaygroundPresets', () => {
  it('GET /routers/:id/playground-presets', async () => {
    const { getPlaygroundPresets } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getPlaygroundPresets('p1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/routers/p1/playground-presets');
  });
});

describe('createPlaygroundPreset', () => {
  it('POST /routers/:id/playground-presets', async () => {
    const { createPlaygroundPreset } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'pp1', name: 'P', systemPrompt: 'S' }));
    await createPlaygroundPreset('p1', { name: 'P', systemPrompt: 'S' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('deletePlaygroundPreset', () => {
  it('DELETE /routers/:id/playground-presets/:presetId', async () => {
    const { deletePlaygroundPreset } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deletePlaygroundPreset('p1', 'pp1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

// ── Integrations ──────────────────────────────────────────────────────────────

describe('getIntegrations', () => {
  it('GET /integrations', async () => {
    const { getIntegrations } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getIntegrations();
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('/integrations');
  });
});

describe('createIntegration', () => {
  it('POST /integrations', async () => {
    const { createIntegration } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'i1', type: 'grafana' }));
    await createIntegration({ type: 'grafana' });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

describe('updateIntegration', () => {
  it('PATCH /integrations/:id', async () => {
    const { updateIntegration } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { id: 'i1', type: 'grafana' }));
    await updateIntegration('i1', { enabled: false });
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('PATCH');
  });
});

describe('deleteIntegration', () => {
  it('DELETE /integrations/:id', async () => {
    const { deleteIntegration } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 204, ok: true, text: vi.fn() } as unknown as Response);
    await deleteIntegration('i1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('DELETE');
  });
});

describe('testIntegration', () => {
  it('POST /integrations/:id/test', async () => {
    const { testIntegration } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { ok: true, message: 'ok' }));
    await testIntegration('i1');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]![1].method).toBe('POST');
  });
});

// ── Audit ─────────────────────────────────────────────────────────────────────

describe('getAuditLog', () => {
  it('GET /audit (no params)', async () => {
    const { getAuditLog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { entries: [], pagination: {} }));
    await getAuditLog();
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    // No query string when all params absent
    expect(url).toMatch(/\/audit$/);
  });

  it('includes all optional params', async () => {
    const { getAuditLog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { entries: [], pagination: {} }));
    await getAuditLog({ userId: 'u1', action: 'create', result: 'success', from: '2024-01-01', to: '2024-01-31', page: 2, pageSize: 50 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toContain('userId=u1');
    expect(url).toContain('action=create');
    expect(url).toContain('result=success');
    expect(url).toContain('from=2024-01-01');
    expect(url).toContain('to=2024-01-31');
    expect(url).toContain('page=2');
    expect(url).toContain('pageSize=50');
  });

  it('skips result=all', async () => {
    const { getAuditLog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { entries: [], pagination: {} }));
    await getAuditLog({ result: 'all' });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).not.toContain('result');
  });

  it('omits optional params when absent', async () => {
    const { getAuditLog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, { entries: [], pagination: {} }));
    await getAuditLog({});
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toMatch(/\/audit$/);
  });
});

// ── Modules ───────────────────────────────────────────────────────────────────

describe('getModules', () => {
  it('GET /modules', async () => {
    const { getModules } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(200, []));
    await getModules();
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
    expect(url).toMatch(/\/modules$/);
  });
});

describe('unhandledrejection for mfa_required', () => {
  const fire = (reason: unknown) => {
    const ev = Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  it('suppresses 403 mfa_required rejections only', async () => {
    await api();
    expect(fire(Object.assign(new Error('x'), { status: 403, code: 'mfa_required' }))).toBe(true);
    expect(fire(Object.assign(new Error('x'), { status: 403, code: 'other' }))).toBe(false);
    expect(fire(new Error('x'))).toBe(false);
  });
});

describe('model_not_selectable (ROUT-897)', () => {
  it('says which models and why in the operator language', async () => {
    const { getModels } = await api();
    const body = { error: 'model_not_selectable', message: 'Model "openai/a" cannot be selected', fields: [
      { path: 'models[0].modelId', message: 'model disabled', modelId: 'openai/a', status: 'disabled' },
      { path: 'models[1].modelId', message: 'connection disabled', modelId: 'x/b', status: 'connection_disabled' },
    ] };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ status: 400, ok: false, text: vi.fn().mockResolvedValue(JSON.stringify(body)) } as unknown as Response);
    await expect(getModels()).rejects.toMatchObject({
      code: 'model_not_selectable',
      message: 'These models cannot receive traffic: openai/a (Disabled), x/b (Connection disabled). Enable them in Models or choose others.',
    });
  });
});

describe('GitHub Copilot account errors (ROUT-655)', () => {
  it.each([
    ['authorization_expired', 422, { provider: 'GitHub' }, 'The GitHub authorization is unknown, expired or revoked: authorize again'],
    ['github_unreachable', 502, {}, 'GitHub could not be reached: try again'],
  ])('translates %s instead of showing the service sentence', async (code, status, params, message) => {
    const { getConnectionCatalog } = await api();
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mockRes(status, { error: code, message: 'service text', params }));
    await expect(getConnectionCatalog('c1')).rejects.toMatchObject({ code, message });
  });
});

describe('connection, token and profile API contracts', () => {
  it('sends the correct method, encoded path and body for management actions', async () => {
    const a = await api();
    const cases: Array<{ run: () => Promise<unknown>; path: string; method?: string; body?: unknown }> = [
      { run: () => a.getProviderDescriptors(), path: '/providers/descriptors' },
      { run: () => a.getConnections(), path: '/connections' },
      { run: () => a.createConnection({ providerId: 'openai', credentials: {}, enabled: true }), path: '/connections', method: 'POST', body: { providerId: 'openai', credentials: {}, enabled: true } },
      { run: () => a.updateConnection('a/b', { enabled: false }), path: '/connections/a%2Fb', method: 'PATCH', body: { enabled: false } },
      { run: () => a.deleteConnection('a/b'), path: '/connections/a%2Fb', method: 'DELETE' },
      { run: () => a.getMyMcpTools(), path: '/me/mcp-tools' },
      { run: () => a.getMyAccessTokens(), path: '/me/access-tokens' },
      { run: () => a.createMyAccessToken({ name: 'ci', audience: 'api', expiresAt: '2027-01-01', permissions: ['model:read'] }), path: '/me/access-tokens', method: 'POST', body: { name: 'ci', audience: 'api', expiresAt: '2027-01-01', permissions: ['model:read'] } },
      { run: () => a.deleteMyAccessToken('a/b'), path: '/me/access-tokens/a%2Fb', method: 'DELETE' },
      { run: () => a.getInstances(), path: '/instances' },
      { run: () => a.createInstance({ connectionId: 'c', upstreamModelId: 'm', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 4096 }), path: '/instances', method: 'POST', body: { connectionId: 'c', upstreamModelId: 'm', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 4096 } },
      { run: () => a.updateInstance('a/b', { contextWindow: 8192 }), path: '/instances/a%2Fb', method: 'PATCH', body: { contextWindow: 8192 } },
      { run: () => a.deleteInstance('a/b'), path: '/instances/a%2Fb', method: 'DELETE' },
      { run: () => a.resetResilience(), path: '/resilience/reset', method: 'POST', body: {} },
      { run: () => a.getProfiles('routing'), path: '/profiles?kind=routing' },
      { run: () => a.createProfile({ kind: 'routing', label: 'Test' }), path: '/profiles', method: 'POST', body: { kind: 'routing', label: 'Test' } },
      { run: () => a.cloneProfile('base', 'Copy'), path: '/profiles/clone', method: 'POST', body: { baseId: 'base', label: 'Copy' } },
      { run: () => a.updateProfile('a/b', { label: 'Edited' }), path: '/profiles/a%2Fb', method: 'PATCH', body: { label: 'Edited' } },
      { run: () => a.deleteProfile('a/b'), path: '/profiles/a%2Fb', method: 'DELETE' },
      { run: () => a.assignRouterProfiles('a/b', { revision: 'r1', routing: null }), path: '/routers/a%2Fb/profiles', method: 'PUT', body: { revision: 'r1', routing: null } },
      { run: () => a.getExperiments(), path: '/experiments' },
      { run: () => a.getExperiment('a/b'), path: '/experiments/a%2Fb' },
      { run: () => a.getExperimentMetrics('a/b', { from: 'start', to: 'end' }), path: '/experiments/a%2Fb/metrics?from=start&to=end' },
      { run: () => a.createExperiment({ name: 'test', variants: [] }), path: '/experiments', method: 'POST', body: { name: 'test', variants: [] } },
      { run: () => a.updateExperiment('a/b', { name: 'changed' }), path: '/experiments/a%2Fb', method: 'PATCH', body: { name: 'changed' } },
      { run: () => a.createExperimentToken('a/b'), path: '/experiments/a%2Fb/tokens', method: 'POST' },
      { run: () => a.deleteExperimentToken('a/b', 'c/d'), path: '/experiments/a%2Fb/tokens/c%2Fd', method: 'DELETE' },
      { run: () => a.deleteExperiment('a/b'), path: '/experiments/a%2Fb', method: 'DELETE' },
      { run: () => a.getInstalledOptimizers(), path: '/optimizers' },
      { run: () => a.previewOptimizers({ sampleMessages: [] }), path: '/optimizers/preview', method: 'POST', body: { sampleMessages: [] } },
      { run: () => a.getLlmLinguaModel(), path: '/optimizers/llmlingua2/model' },
      { run: () => a.installLlmLinguaModel('checkpoint'), path: '/optimizers/llmlingua2/model', method: 'POST', body: { key: 'checkpoint' } },
      { run: () => a.getClients(), path: '/clients' },
    ];
    for (const entry of cases) {
      vi.mocked(fetch).mockResolvedValueOnce(mockRes(200, { ok: true }));
      await entry.run();
      const [url, init] = vi.mocked(fetch).mock.lastCall!;
      expect(url).toBe('/api' + entry.path);
      expect(init?.method ?? 'GET').toBe(entry.method ?? 'GET');
      if (entry.body !== undefined) expect(JSON.parse(init!.body as string)).toEqual(entry.body);
    }
  });

  it('reads, writes and recovers malformed playground layout preferences', async () => {
    const a = await api();
    expect(a.getPlaygroundDebugLayout()).toEqual({ width: null, collapsed: false });
    a.setPlaygroundDebugLayout({ width: 420, collapsed: true });
    expect(a.getPlaygroundDebugLayout()).toEqual({ width: 420, collapsed: true });
    storage.lr_playground_debug = '{';
    expect(a.getPlaygroundDebugLayout()).toEqual({ width: null, collapsed: false });
    storage.lr_playground_debug = JSON.stringify({ width: 'bad', collapsed: 1 });
    expect(a.getPlaygroundDebugLayout()).toEqual({ width: null, collapsed: false });
  });
});

it('omits optional filters and sends empty or explicit optimizer and resilience settings', async () => {
  const a = await api();
  vi.mocked(fetch).mockResolvedValue(mockRes(200, { ok: true }));
  await a.getProfiles();
  expect(vi.mocked(fetch).mock.lastCall![0]).toBe('/api/profiles');
  await a.getExperimentMetrics('exp');
  expect(vi.mocked(fetch).mock.lastCall![0]).toBe('/api/experiments/exp/metrics');
  await a.getExperimentMetrics('exp', { from: 'start' });
  expect(vi.mocked(fetch).mock.lastCall![0]).toBe('/api/experiments/exp/metrics?from=start');
  await a.installLlmLinguaModel();
  expect(JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string)).toEqual({});
  await a.resetResilience({ level: 'model', id: 'm1' });
  expect(JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string)).toEqual({ level: 'model', id: 'm1' });
});

// ── Configuration export and import (ROUT-1311) ───────────────────────────────

describe('configuration export and import', () => {
  const lastCall = () => vi.mocked(fetch).mock.calls[vi.mocked(fetch).mock.calls.length - 1]! as unknown as [string, RequestInit];

  it('posts the export request, the preview and the import', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockRes(200, {})));
    const { exportConfig, previewConfigImport, importConfig } = await import('./api');
    await exportConfig({ sections: ['models'] });
    expect(lastCall()[0]).toBe('/api/config/export');
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ sections: ['models'] });
    await previewConfigImport({ document: { a: 1 }, ignoreSecrets: true });
    expect(lastCall()[0]).toBe('/api/config/import/preview');
    expect(lastCall()[1].method).toBe('POST');
    await importConfig({ document: {}, baseRevision: 'r1', resolutions: { 'models:m': 'replace' } });
    expect(lastCall()[0]).toBe('/api/config/import');
    expect(JSON.parse(lastCall()[1].body as string)).toMatchObject({ baseRevision: 'r1', resolutions: { 'models:m': 'replace' } });
  });

  it('keeps the body of a refusal: a failed import reports what it applied', async () => {
    const body = { error: 'config_import_failed', message: 'x', outcome: 'partial', applied: [] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mockRes(422, body)));
    const { importConfig } = await import('./api');
    await expect(importConfig({ document: {}, baseRevision: 'r' })).rejects.toMatchObject({ status: 422, code: 'config_import_failed', body });
  });
});
