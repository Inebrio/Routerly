/** RLY-630: a slow token refresh against the real account file (api.test.ts mocks the store). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { api, primePermissionCheckSafeForTests, resetRefreshStateForTests } from './api.js';
import { saveAccount, removeAccount, renameAccount, listAccounts, getCurrentAccount, applyRefresh } from './store.js';

const FILE = join(process.env.ROUTERLY_HOME!, 'cli', 'config.json');
const DIR = dirname(FILE);
const expiring = {
  alias: 'home', serverUrl: 'http://localhost:3000', email: 'a@example.com',
  token: 'old', expiresAt: Date.now() + 60_000, refreshToken: 'rt-old',
};

const answer = (status: number, body: object) => ({ status, ok: status < 400, json: async () => body }) as unknown as Response;
const session = { token: 'new', refreshToken: 'rt-new' };

/** The refresh answers only after `meanwhile` ran; every other call succeeds. */
function server(meanwhile: () => Promise<unknown>, refresh = answer(200, session)) {
  const sent: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (!url.endsWith('/api/auth/refresh')) {
      sent.push((init.headers as Record<string, string>)['Authorization']!);
      return answer(200, {});
    }
    await meanwhile();
    return refresh;
  }));
  return sent;
}

beforeEach(async () => {
  primePermissionCheckSafeForTests();
  resetRefreshStateForTests();
  await rm(FILE, { force: true });
  await saveAccount({ ...expiring });
});
afterEach(async () => {
  await chmod(DIR, 0o700);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const refreshCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/api/auth/refresh')).length;
const expired = () => saveAccount({ ...expiring, expiresAt: Date.now() - 1000 });

// Root writes into any folder.
describe.skipIf(process.getuid?.() === 0)('token refresh when the account file cannot be saved', () => {
  it('expired session: fails with the save error before spending the refresh token, and renews later', async () => {
    await expired();
    const before = await readFile(FILE, 'utf-8');
    const sent = server(async () => {});
    await chmod(DIR, 0o500);
    await expect(api('GET', '/api/models')).rejects.toThrow(/Cannot save .*Nothing was changed/);
    expect(refreshCalls()).toBe(0);
    expect(sent).toEqual([]);
    expect(await readFile(FILE, 'utf-8')).toBe(before);

    await chmod(DIR, 0o700);
    await api('GET', '/api/models');
    expect(sent).toEqual(['Bearer new']);
    expect(await getCurrentAccount()).toMatchObject({ refreshToken: 'rt-new' });
  });

  it('session about to expire: goes on with the current token, spends nothing and says it once', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = server(async () => {});
    await chmod(DIR, 0o500);
    await api('GET', '/api/models');
    await api('GET', '/api/routers');
    expect(sent).toEqual(['Bearer old', 'Bearer old']);
    expect(refreshCalls()).toBe(0);
    expect(said.mock.calls.flat()).toEqual([expect.stringMatching(/Cannot save .*Nothing was changed/)]);
  });

  it('a save that fails after the refresh: the next requests keep the new session, the token is spent once', async () => {
    await expired();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = server(() => chmod(DIR, 0o500));
    await api('GET', '/api/models');
    await api('GET', '/api/routers');
    expect(sent).toEqual(['Bearer new', 'Bearer new']);
    expect(refreshCalls()).toBe(1);
  });
});

describe('token refresh while other commands change the accounts', () => {
  it('saves the new session on the account', async () => {
    const sent = server(async () => {});
    await api('GET', '/api/models');
    expect(sent).toEqual(['Bearer new']);
    expect(await getCurrentAccount()).toMatchObject({ token: 'new', refreshToken: 'rt-new' });
  });

  it('does not bring back an account removed during the refresh', async () => {
    const sent = server(() => removeAccount('home'));
    await api('GET', '/api/models');
    expect(await listAccounts()).toEqual([]);
    expect(sent).toEqual(['Bearer new']); // the running command still finishes
  });

  it('keeps the new name of an account renamed during the refresh', async () => {
    server(() => renameAccount('home', 'house'));
    await api('GET', '/api/models');
    expect(await listAccounts()).toMatchObject([{ alias: 'house', token: 'new', refreshToken: 'rt-new' }]);
  });

  it('does not replace a login made during the refresh', async () => {
    server(() => saveAccount({ ...expiring, token: 'login', refreshToken: 'rt-login' }));
    await api('GET', '/api/models');
    expect(await listAccounts()).toMatchObject([{ token: 'login', refreshToken: 'rt-login' }]);
  });

  it('refused because another command refreshed first: uses the session that one saved', async () => {
    const sent = server(
      () => applyRefresh('rt-old', { token: 'theirs', expiresAt: Date.now() + 3_600_000, refreshToken: 'rt-theirs' }),
      answer(401, { error: 'invalid_refresh_token' }),
    );
    await api('GET', '/api/models');
    expect(sent).toEqual(['Bearer theirs']);
  });

  it('never overwrites a file that became unreadable, says which one, and finishes the command', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = server(() => writeFile(FILE, '{broken'));
    await api('GET', '/api/models');
    expect(await readFile(FILE, 'utf-8')).toBe('{broken');
    expect(said.mock.calls.flat().join(' ')).toContain(FILE);
    expect(sent).toEqual(['Bearer new']);
  });
});
