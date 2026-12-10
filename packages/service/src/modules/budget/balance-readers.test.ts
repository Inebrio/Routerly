import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConnection } from '@routerly/shared';

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(async () => []) }));

const codexAuth = vi.fn(async () => ({ accessToken: 'chatgpt-token', accountId: 'acc-1' }));
vi.mock('../reverse-proxy/lanes/openaiOAuthForward.js', () => ({ resolveOpenAICodexAuth: (...a: unknown[]) => codexAuth(...(a as [])) }));

import { balanceReaders } from './balance-readers.js';

const KEY = 'sk-secret-balance-key';
const conn = (providerId: string, endpoint?: string) =>
  ({ id: 'c1', providerId, label: 'x', credentials: { apiKey: KEY }, enabled: true, ...(endpoint ? { endpoint } : {}) }) as unknown as ProviderConnection;
const readerFor = (c: ProviderConnection) => balanceReaders.find(r => r.supports(c));

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) => fetchMock.mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const read = (c: ProviderConnection) => { vi.stubGlobal('fetch', fetchMock); return readerFor(c)!.read(c, new AbortController().signal); };
afterEach(() => { vi.unstubAllGlobals(); fetchMock.mockReset(); codexAuth.mockClear(); });

const deepseek = conn('deepseek');
const openrouter = conn('custom', 'https://openrouter.ai/api/v1');
const moonshot = conn('custom', 'https://api.moonshot.ai/v1');
const siliconflow = conn('custom', 'https://api.siliconflow.com/v1');
const chatgpt = conn('openai-oauth');

describe('which connection has a balance reader (ROUT-1366)', () => {
  it('matches the official host in https only', () => {
    for (const c of [deepseek, openrouter, moonshot, siliconflow, chatgpt]) expect(readerFor(c)).toBeDefined();
  });

  it('a proxy, a plain http endpoint, a key-based provider or a connection without a key is unsupported', () => {
    for (const c of [
      conn('deepseek', 'https://proxy.example.com/v1'), conn('custom', 'http://api.deepseek.com/v1'), conn('custom', 'https://api.deepseek.com.evil.test/v1'),
      conn('openai'), conn('anthropic'), conn('mistral'), conn('xai'), conn('custom', 'not a url'),
      { ...deepseek, credentials: {} } as ProviderConnection,
    ]) expect(readerFor(c)).toBeUndefined();
  });
});

describe('recorded answers', () => {
  it('DeepSeek: the USD balance with the connection key, redirects refused', async () => {
    answer({ is_available: true, balance_infos: [
      { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' },
      { currency: 'USD', total_balance: '110.50', granted_balance: '10.00', topped_up_balance: '100.50' },
    ] });
    expect(await read(deepseek)).toEqual([{ window: 'balance', unit: 'usd', remaining: 110.5 }]);
    expect(fetchMock).toHaveBeenCalledWith('https://api.deepseek.com/user/balance', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: `Bearer ${KEY}` }),
    }));
  });

  it('DeepSeek: another currency is informative; a zero USD beside a CNY balance is not reported as empty', async () => {
    answer({ balance_infos: [{ currency: 'USD', total_balance: '0' }, { currency: 'CNY', total_balance: '70' }] });
    expect(await read(deepseek)).toEqual([{ window: 'balance_cny', unit: 'units', remaining: 70 }]);
  });

  it('OpenRouter: the effective budget of the key, a period window when it resets', async () => {
    answer({ data: { limit: 50, limit_remaining: 40, effective_budget: { limit_usd: 20, remaining_usd: 5, reset_interval: 'weekly', resets_at: '2026-12-14T00:00:00Z' } } });
    expect(await read(openrouter)).toEqual([{ window: 'weekly', unit: 'usd', limit: 20, used: 15, resetsAt: '2026-12-14T00:00:00Z' }]);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://openrouter.ai/api/v1/key');
  });

  it('OpenRouter: a cap without reset is a balance with a real ceiling; fallback to the key limit', async () => {
    answer({ data: { effective_budget: { limit_usd: 10, remaining_usd: 4, reset_interval: null } } });
    expect(await read(openrouter)).toEqual([{ window: 'balance', unit: 'usd', limit: 10, remaining: 4 }]);
    answer({ data: { limit: 100, limit_remaining: 99.5, limit_reset: 'monthly' } });
    expect(await read(openrouter)).toEqual([{ window: 'monthly', unit: 'usd', limit: 100, used: 0.5 }]);
    answer({ data: { limit: 100, limit_remaining: -1, limit_reset: null } });
    expect(await read(openrouter)).toEqual([{ window: 'balance', unit: 'usd', limit: 100, remaining: 0 }]);
  });

  it('OpenRouter: a key without a cap, or with a cap of 0, has no window', async () => {
    answer({ data: { limit: null, limit_remaining: null, usage: 3 } });
    expect(await read(openrouter)).toEqual([]);
    answer({ data: { limit: 0, limit_remaining: 0 } });
    expect(await read(openrouter)).toEqual([]);
  });

  it('Moonshot and SiliconFlow', async () => {
    answer({ code: 0, status: true, data: { available_balance: 49.58, voucher_balance: 46.58, cash_balance: -3 } });
    expect(await read(moonshot)).toEqual([{ window: 'balance', unit: 'usd', remaining: 49.58 }]);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.moonshot.ai/v1/users/me/balance');
    answer({ code: 20000, status: true, data: { balance: '0.88', chargeBalance: '88.00', totalBalance: '88.88' } });
    expect(await read(siliconflow)).toEqual([{ window: 'balance', unit: 'usd', remaining: 88.88 }]);
    expect(fetchMock.mock.calls[1]![0]).toBe('https://api.siliconflow.com/v1/user/info');
  });

  it('ChatGPT account: the 5 hour and weekly windows, with the account id', async () => {
    answer({ rate_limit: {
      primary_window: { used_percent: 42, limit_window_seconds: 18_000, reset_at: 1_800_000_000 },
      secondary_window: { used_percent: 7.5, limit_window_seconds: 604_800, reset_at: 1_800_500_000 },
    } });
    expect(await read(chatgpt)).toEqual([
      { window: 'unified-5h', unit: 'percent', limit: 100, used: 42, resetsAt: new Date(1_800_000_000_000).toISOString() },
      { window: 'unified-7d', unit: 'percent', limit: 100, used: 7.5, resetsAt: new Date(1_800_500_000_000).toISOString() },
    ]);
    expect(fetchMock).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/usage', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer chatgpt-token', 'chatgpt-account-id': 'acc-1' }),
    }));
  });

  it('ChatGPT account: a missing window or another duration is skipped; a failing login is auth', async () => {
    answer({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 86_400, reset_at: 1_800_000_000 }, secondary_window: null } });
    expect(await read(chatgpt)).toEqual([]);
    codexAuth.mockRejectedValueOnce(new Error('openai-oauth auth file /home/x/.codex/auth.json missing'));
    await expect(read(chatgpt)).rejects.toMatchObject({ category: 'auth', message: 'auth' });
  });

  it.each([[401, 'auth'], [403, 'auth'], [429, 'rate_limited'], [500, 'invalid_response']])('HTTP %i is %s, and the provider text is not kept', async (status, category) => {
    answer(`bad key ${KEY}`, status);
    const err = await read(deepseek).catch(e => e);
    expect(err).toMatchObject({ category, message: category });
  });

  it.each<[string, ProviderConnection, unknown]>([
    ['not JSON', deepseek, '<html>'],
    ['no list', deepseek, { balance_infos: 'x' }],
    ['no usable currency', deepseek, { balance_infos: [] }],
    ['an empty amount', deepseek, { balance_infos: [{ currency: 'USD', total_balance: '' }] }],
    ['a word amount', deepseek, { balance_infos: [{ currency: 'USD', total_balance: 'lots' }] }],
    ['no data', openrouter, {}],
    ['a cap without remaining', openrouter, { data: { limit: 10 } }],
    ['an error code', moonshot, { code: 5, data: { available_balance: 1 } }],
    ['a null amount', moonshot, { code: 0, data: { available_balance: null } }],
    ['no total', siliconflow, { code: 20000, data: { balance: '1' } }],
    ['no rate_limit', chatgpt, {}],
    ['a window without percent', chatgpt, { rate_limit: { primary_window: { limit_window_seconds: 18_000, reset_at: 1 } } }],
  ])('%s is invalid_response', async (_name, connection, body) => {
    answer(body);
    await expect(read(connection)).rejects.toMatchObject({ category: 'invalid_response' });
  });
});
