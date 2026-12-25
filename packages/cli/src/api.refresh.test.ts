/** RLY-630: a slow token refresh against the real account file (api.test.ts mocks the store). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { api, primePermissionCheckSafeForTests } from './api.js';
import { saveAccount, removeAccount, renameAccount, listAccounts, getCurrentAccount, applyRefresh } from './store.js';

const FILE = join(process.env.ROUTERLY_HOME!, 'cli', 'config.json');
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
  await rm(FILE, { force: true });
  await saveAccount({ ...expiring });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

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
