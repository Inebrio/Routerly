import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import type { ProviderConnection } from '@routerly/shared';
import {
  resolveGithubCopilotCredential,
  clearCopilotSessions,
  startCopilotDeviceFlow,
  pollCopilotDeviceFlow,
  COPILOT_REAUTH_MESSAGE,
  GithubCopilotAdapter,
} from './github-copilot.js';
import { getProviderAdapter } from './registry.js';
import { loadCredentialKey, encryptCredential } from '../../lib/crypto-cred.js';
import { getOrCreateSecret } from '../config/loader.js';
import { classifyUpstreamError } from '../resilience/classifier.js';
import { upstreamResponseFromError } from '../reverse-proxy/execute.js';

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<typeof import('../config/loader.js')>()), readConfig: vi.fn(), writeConfig: vi.fn(), getOrCreateSecret: vi.fn() }));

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

describe('failures and cache (ROUT-655)', () => {
  it('merges concurrent exchanges and forgets a failed one', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500)).mockResolvedValueOnce(exchange('cop1', 1800));
    const both = await Promise.allSettled([resolveGithubCopilotCredential(conn), resolveGithubCopilotCredential(conn)]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await resolveGithubCopilotCredential(conn)).token).toBe('cop1');
  });

  it('never reuses the token of a previous authorization', async () => {
    fetchMock.mockResolvedValueOnce(exchange('cop1', 1800)).mockResolvedValueOnce(exchange('cop2', 1800));
    await resolveGithubCopilotCredential(conn);
    const again = { ...conn, credentials: { oauthEnc: encryptCredential('gho_new') } } as ProviderConnection;
    expect((await resolveGithubCopilotCredential(again)).token).toBe('cop2');
  });

  it('keeps a token without expires_at for 25 minutes, minus the refresh window', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => json({ token: 'cop' }));
    await resolveGithubCopilotCredential(conn);
    vi.advanceTimersByTime(19 * 60_000);
    await resolveGithubCopilotCredential(conn);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2 * 60_000);
    await resolveGithubCopilotCredential(conn);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails without calling GitHub when the connection has no authorization', async () => {
    await expect(resolveGithubCopilotCredential({ ...conn, credentials: {} } as ProviderConnection))
      .rejects.toMatchObject({ status: 401, message: expect.stringContaining('authorize it first') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shapes a rate limit like an SDK error so the classifier reads retry-after', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '30' } }));
    const err = await resolveGithubCopilotCredential(conn).catch((e: unknown) => e);
    expect(classifyUpstreamError(err, upstreamResponseFromError(err))).toEqual({ category: 'rate-limit', retryAfterMs: 30_000 });
  });

  it('classifies a network failure as a timeout', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const err = await resolveGithubCopilotCredential(conn).catch((e: unknown) => e);
    expect(classifyUpstreamError(err, upstreamResponseFromError(err)).category).toBe('timeout');
  });

  it('throws the credential error from the adapter call', async () => {
    const model = { id: 'm', provider: 'github-copilot', credentialError: new Error('nope') } as never;
    await expect(new GithubCopilotAdapter().chatCompletion({ model: 'm', messages: [] }, model)).rejects.toThrow('nope');
  });
});

describe('upstream headers and 401 (ROUT-655)', () => {
  const model = { id: 'c/gpt-4.1', upstreamModelId: 'gpt-4.1', provider: 'github-copilot', apiKey: 'cop1', endpoint: 'http://mock' } as never;
  const answer = () => new Response(JSON.stringify({ id: 'x', choices: [] }), { headers: { 'content-type': 'application/json' } });
  /** The SDK takes its fetch from the client options; capture what goes on the wire. */
  async function sent(messages: unknown[], status = 200) {
    const adapter = new GithubCopilotAdapter();
    const seen: Headers[] = [];
    const wire = async (_url: unknown, init: { headers: Record<string, string> }) => {
      seen.push(new Headers(init.headers));
      return status === 200 ? answer() : new Response('{}', { status, headers: { 'content-type': 'application/json' } });
    };
    const original = (adapter as never as { getClient: (m: never) => { fetch: unknown } }).getClient.bind(adapter);
    vi.spyOn(adapter as never as { getClient: (m: never) => unknown }, 'getClient').mockImplementation((m: never) => {
      const client = original(m);
      client.fetch = wire;
      return client;
    });
    await adapter.chatCompletion({ model: 'm', messages } as never, model).catch(() => {});
    return seen[0]!;
  }

  it('marks a user turn, an agent turn and a vision request', async () => {
    const user = await sent([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:' } }] }]);
    expect(user.get('x-initiator')).toBe('user');
    expect(user.get('copilot-vision-request')).toBe('true');
    expect(user.get('editor-version')).toBeTruthy();
    expect(user.get('openai-intent')).toBe('conversation-panel');
    const agent = await sent([{ role: 'user', content: 'a' }, { role: 'tool', content: 'b', tool_call_id: 't' }]);
    expect(agent.get('x-initiator')).toBe('agent');
    expect(agent.get('copilot-vision-request')).toBeNull();
  });

  it('forgets the cached Copilot token on a 401', async () => {
    fetchMock.mockImplementation(async () => exchange('cop1', 1800));
    await resolveGithubCopilotCredential(conn);
    await sent([{ role: 'user', content: 'a' }], 401);
    await resolveGithubCopilotCredential(conn);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('registry', () => {
  it('dispatches github-copilot to its adapter', () => {
    expect(getProviderAdapter({ id: 'm', provider: 'github-copilot' } as never).constructor.name).toBe('GithubCopilotAdapter');
  });
});
