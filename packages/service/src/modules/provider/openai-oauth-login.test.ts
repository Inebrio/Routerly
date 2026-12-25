import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from 'vitest';
import { startOpenAILogin, pollOpenAILogin, cancelOpenAILogin, _resetLoginSessions } from './openai-oauth-login.js';
import { readConfig, writeConfig, getOrCreateSecret } from '../config/loader.js';
import { loadCredentialKey, decryptCredential } from '../../lib/crypto-cred.js';

vi.mock('../config/loader.js', async () => {
  const { updateConfigVia } = await import('../../test-support/update-config.js');
  const readConfig = vi.fn(), writeConfig = vi.fn();
  return { readConfig, writeConfig, updateConfig: updateConfigVia(readConfig, writeConfig), getOrCreateSecret: vi.fn() };
});
const mockRead = vi.mocked(readConfig as (k: string) => Promise<any>);
const mockWrite = vi.mocked(writeConfig as (k: string, v: any) => Promise<void>);

beforeAll(async () => {
  vi.mocked(getOrCreateSecret).mockResolvedValue('d'.repeat(64));
  await loadCredentialKey();
});
beforeEach(() => { _resetLoginSessions(); mockRead.mockResolvedValue([]); });
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const usercode = () => json(200, { device_auth_id: 'dev1', user_code: 'ABCD-EFGH1', interval: '1', expires_at: new Date(Date.now() + 60_000).toISOString() });

describe('OpenAI device login', () => {
  it('starts, stays pending on 403, completes into an encrypted connection without leaking tokens', async () => {
    const access = jwt(Math.floor(Date.now() / 1000) + 3600);
    const f = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(usercode())
      .mockResolvedValueOnce(json(403))
      .mockResolvedValueOnce(json(200, { authorization_code: 'ac', code_verifier: 'cv' }))
      .mockResolvedValueOnce(json(200, { access_token: access, refresh_token: 'rt-secret' }));
    const s = await startOpenAILogin({ label: 'mine' });
    expect(s).toMatchObject({ status: 'pending', userCode: 'ABCD-EFGH1', verificationUrl: 'https://auth.openai.com/codex/device' });
    expect((await pollOpenAILogin(s.loginId))!.status).toBe('pending');
    // within the interval: no extra upstream call
    expect((await pollOpenAILogin(s.loginId))!.status).toBe('pending');
    expect(f).toHaveBeenCalledTimes(2);
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 2000);
    const done = await pollOpenAILogin(s.loginId);
    vi.useRealTimers();
    expect(done!.status).toBe('completed');
    expect(JSON.stringify(done)).not.toContain('rt-secret');
    const saved = mockWrite.mock.calls[0]![1][0];
    expect(saved).toMatchObject({ providerId: 'openai-oauth', label: 'mine' });
    expect(decryptCredential(saved.credentials.refreshEnc)).toBe('rt-secret');
    expect(saved.credentials.oauthEnc).not.toContain(access);
    const exchange = f.mock.calls[3]![1]!.body as string;
    expect(exchange).toContain('grant_type=authorization_code');
    expect(exchange).toContain('deviceauth%2Fcallback');
  });

  it('re-authentication replaces only the target connection and drops a file reference', async () => {
    mockRead.mockResolvedValue([{ id: 'c1', providerId: 'openai-oauth', label: 'x', credentials: { authFilePath: '/a.json' } }, { id: 'c2', providerId: 'openai', label: 'y', credentials: { apiKey: 'k' } }]);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(usercode()).mockResolvedValueOnce(json(200, { authorization_code: 'a', code_verifier: 'v' }))
      .mockResolvedValueOnce(json(200, { access_token: jwt(9999999999), refresh_token: 'r' }));
    const s = await startOpenAILogin({ connectionId: 'c1' });
    expect((await pollOpenAILogin(s.loginId))!.connectionId).toBe('c1');
    const saved = mockWrite.mock.calls[0]![1];
    expect(saved[0].credentials.authFilePath).toBeUndefined();
    expect(saved[0].credentials.oauthEnc).toBeTruthy();
    expect(saved[1].credentials).toEqual({ apiKey: 'k' });
  });

  it('reports denied, error, expired and cancelled', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(usercode()).mockResolvedValueOnce(json(401));
    const a = await startOpenAILogin({});
    expect((await pollOpenAILogin(a.loginId))!.status).toBe('denied');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(usercode());
    const b = await startOpenAILogin({});
    expect(cancelOpenAILogin(b.loginId)!.status).toBe('cancelled');
    expect((await pollOpenAILogin(b.loginId))!.status).toBe('cancelled');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(200, { device_auth_id: 'd', user_code: 'U', interval: '1', expires_at: new Date(Date.now() - 1000).toISOString() }));
    const c = await startOpenAILogin({});
    expect((await pollOpenAILogin(c.loginId))!.status).toBe('expired');
    expect(await pollOpenAILogin('nope')).toBeUndefined();
  });

  it('fails start cleanly when OpenAI refuses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json(500));
    await expect(startOpenAILogin({})).rejects.toThrow(/HTTP 500/);
  });
});
