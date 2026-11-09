import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { ProviderConnection } from '@routerly/shared';
import {
  resolveGithubCopilotCredential,
  clearCopilotSessions,
  startCopilotDeviceFlow,
  pollCopilotDeviceFlow,
  listCopilotModels,
  COPILOT_REAUTH_MESSAGE,
} from './github-copilot.js';
import { getProviderAdapter } from './registry.js';
import { loadCredentialKey, encryptCredential } from '../../lib/crypto-cred.js';
import { getOrCreateSecret } from '../config/loader.js';

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), getOrCreateSecret: vi.fn() }));

const GH_TOKEN = 'gho_secretgithubtoken';
let conn: ProviderConnection;

beforeAll(async () => {
  vi.mocked(getOrCreateSecret).mockResolvedValue('d'.repeat(64));
  await loadCredentialKey();
  conn = {
    id: 'c1', providerId: 'github-copilot', label: 'copilot', enabled: true,
    credentials: { oauthEnc: encryptCredential(GH_TOKEN) },
  } as ProviderConnection;
});

const fetchMock = vi.fn();
beforeEach(() => { clearCopilotSessions(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.useRealTimers(); fetchMock.mockReset(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const exchange = (token: string, ttlSec: number, api = 'https://api.business.githubcopilot.com') =>
  json({ token, expires_at: Math.floor(Date.now() / 1000) + ttlSec, endpoints: { api } });

describe('resolveGithubCopilotCredential', () => {
  it('exchanges the GitHub token, caches it and sends the editor headers', async () => {
    fetchMock.mockResolvedValue(exchange('cop1', 1800));
    const a = await resolveGithubCopilotCredential(conn);
    const b = await resolveGithubCopilotCredential(conn);
    expect(a).toMatchObject({ token: 'cop1', apiBase: 'https://api.business.githubcopilot.com' });
    expect(b.token).toBe('cop1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as { headers: Record<string, string> };
    expect(init.headers['Authorization']).toBe(`token ${GH_TOKEN}`);
    expect(init.headers['Editor-Version']).toBeTruthy();
  });

  it('renews the Copilot token before it expires', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(exchange('cop1', 1800)).mockResolvedValueOnce(exchange('cop2', 1800));
    await resolveGithubCopilotCredential(conn);
    vi.advanceTimersByTime(1800_000 - 299_000); // inside the 5-minute window
    expect((await resolveGithubCopilotCredential(conn)).token).toBe('cop2');
  });

  it('falls back to the default host when the exchange returns a foreign one', async () => {
    fetchMock.mockResolvedValue(exchange('cop1', 1800, 'https://evil.example.com'));
    expect((await resolveGithubCopilotCredential(conn)).apiBase).toBe('https://api.githubcopilot.com');
  });

  it.each([401, 403, 404])('reports a clear re-authorization error on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(json({ message: 'x' }, status));
    await expect(resolveGithubCopilotCredential(conn)).rejects.toThrow(COPILOT_REAUTH_MESSAGE);
  });

  it('never leaks the tokens in error messages', async () => {
    fetchMock.mockResolvedValue(json({}, 401));
    await expect(resolveGithubCopilotCredential(conn)).rejects.not.toThrow(GH_TOKEN);
  });
});

describe('device flow', () => {
  it('starts and maps the response', async () => {
    fetchMock.mockResolvedValue(json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }));
    expect(await startCopilotDeviceFlow()).toEqual({ deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 });
  });

  it.each([
    ['authorization_pending', 'pending'], ['slow_down', 'slow_down'],
    ['expired_token', 'expired'], ['access_denied', 'denied'],
  ])('polls %s -> %s', async (error, status) => {
    fetchMock.mockResolvedValue(json({ error }));
    expect(await pollCopilotDeviceFlow('dc')).toEqual({ status });
  });

  it('returns the access token once authorized', async () => {
    fetchMock.mockResolvedValue(json({ access_token: GH_TOKEN }));
    expect(await pollCopilotDeviceFlow('dc')).toEqual({ status: 'authorized', accessToken: GH_TOKEN });
  });
});

describe('listCopilotModels', () => {
  it('reads the account model ids from the API host', async () => {
    fetchMock.mockResolvedValueOnce(exchange('cop1', 1800)).mockResolvedValueOnce(json({ data: [{ id: 'gpt-4.1' }, { id: 'claude-sonnet-4' }] }));
    expect(await listCopilotModels(conn)).toEqual(['gpt-4.1', 'claude-sonnet-4']);
    expect(fetchMock.mock.calls[1]![0]).toBe('https://api.business.githubcopilot.com/models');
  });
});

describe('registry', () => {
  it('dispatches github-copilot to its adapter', () => {
    expect(getProviderAdapter({ id: 'm', provider: 'github-copilot' } as never).constructor.name).toBe('GithubCopilotAdapter');
  });
});
