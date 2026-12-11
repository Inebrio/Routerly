import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig, ProviderConnection, ProviderReadError, RouterConfig } from '@routerly/shared';

let connections: ProviderConnection[] = [];
let instances: unknown[] = [];
let routers: unknown[] = [];
vi.mock('../config/loader.js', () => {
  const readConfig = vi.fn(async (name: string) => (name === 'connections' ? connections : name === 'instances' ? instances : name === 'routers' ? routers : []));
  return {
    readConfig,
    updateConfig: vi.fn(async (_key: string, mutate: (c: ProviderConnection[]) => ProviderConnection[]) => (connections = mutate(connections))),
    getOrCreateSecret: vi.fn(async () => 'a'.repeat(64)),
  };
});
vi.mock('../usage/usageStore.js', () => ({ readUsageRecords: vi.fn(async () => []) }));
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));

import { loadCredentialKey, encryptCredential } from '../../lib/crypto-cred.js';
import { anthropicQuotaReader } from './anthropic-quota-reader.js';
import { getConnectionQuotaWindows, getLimitUsageSnapshot, isAllowed } from './budget.js';
import { quotaReservePolicy } from '../routing/policies/quota-reserve.js';
import type { PolicyInput } from '../routing/policies/types.js';
import { budgetModule } from './index.js';
import { pollProviderQuota, providerReadStatus } from './provider-read.js';
import { allProviderReads, clearProviderQuota, getProviderRead, recordProviderQuota } from './provider-quota.js';

const NOW = Date.parse('2026-12-10T10:00:00Z');
const RESET_5H = '2026-12-10T13:00:00.000+00:00';
const RESET_7D = '2026-12-15T00:00:00.000+00:00';
const ACCESS = 'sk-ant-oat-ACCESS-SECRET';
const REFRESH = 'sk-ant-ort-REFRESH-SECRET';
const NEW_ACCESS = 'sk-ant-oat-NEW-ACCESS-SECRET';
const NEW_REFRESH = 'sk-ant-ort-NEW-REFRESH-SECRET';

/** Shape of `GET /api/oauth/usage` as reported by public sources; not verified against a live account. */
const usage = (fiveHour = 42, sevenDay = 17) => ({
  five_hour: { utilization: fiveHour, resets_at: RESET_5H },
  seven_day: { utilization: sevenDay, resets_at: RESET_7D },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 3, resets_at: null },
  seven_day_oauth_apps: { utilization: 9, resets_at: null },
  extra_usage: { is_enabled: false },
});
const json = (body: unknown, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

let fetchMock: ReturnType<typeof vi.fn>;
const answer = (...responses: (() => Response)[]) => {
  let i = 0;
  fetchMock.mockImplementation(async () => responses[Math.min(i++, responses.length - 1)]!());
};
const gets = () => fetchMock.mock.calls.filter(c => String(c[0]).endsWith('/api/oauth/usage'));
const posts = () => fetchMock.mock.calls.filter(c => String(c[0]).endsWith('/v1/oauth/token'));

const connection = (over: Partial<ProviderConnection> = {}): ProviderConnection => ({
  id: 'c1', providerId: 'anthropic-oauth', label: 'Claude', enabled: true,
  credentials: { oauthEnc: encryptCredential(ACCESS) }, quota: { provider: { enabled: true } }, ...over,
});
const refreshable = () => connection({ credentials: { oauthEnc: encryptCredential(ACCESS), refreshEnc: encryptCredential(REFRESH), expiresAt: NOW + 24 * 3_600_000 } });
const read = (c = connection()) => anthropicQuotaReader.read(c, new AbortController().signal);

beforeAll(() => loadCredentialKey());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  connections = [connection()];
  instances = [];
  routers = [];
});
afterEach(() => {
  clearProviderQuota();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('anthropic quota reader (ROUT-1377)', () => {
  it('serves anthropic-oauth connections only', () => {
    expect(anthropicQuotaReader.supports(connection())).toBe(true);
    expect(anthropicQuotaReader.supports(connection({ providerId: 'anthropic' }))).toBe(false);
  });

  it('maps the five hour, weekly and per family windows and ignores the rest', async () => {
    answer(() => json(usage()));
    expect(await read()).toEqual([
      { window: 'unified-5h', unit: 'percent', limit: 100, used: 42, resetsAt: RESET_5H },
      { window: 'unified-7d', unit: 'percent', limit: 100, used: 17, resetsAt: RESET_7D },
      { window: 'unified-7d_sonnet', unit: 'percent', limit: 100, used: 3 },
    ]);
  });

  it('skips a window that is null and accepts 0, 100 and no reset', async () => {
    answer(() => json({ five_hour: null, seven_day: { utilization: 0 }, seven_day_haiku: { utilization: 100, resets_at: null }, seven_day_fable: { utilization: 12.5 } }));
    expect(await read()).toEqual([
      { window: 'unified-7d', unit: 'percent', limit: 100, used: 0 },
      { window: 'unified-7d_haiku', unit: 'percent', limit: 100, used: 100 },
      { window: 'unified-7d_fable', unit: 'percent', limit: 100, used: 12.5 },
    ]);
  });

  it.each<[string, unknown]>([
    ['utilization above 100', { five_hour: { utilization: 101 } }],
    ['negative utilization', { five_hour: { utilization: -1 } }],
    ['utilization as a string', { five_hour: { utilization: '10' } }],
    ['no utilization', { five_hour: {} }],
    ['an unreadable reset', { five_hour: { utilization: 1, resets_at: 'x' } }],
    ['a numeric reset', { five_hour: { utilization: 1, resets_at: 1_800_000_000 } }],
    ['a window that is a number', { five_hour: 5 }],
    ['one broken window next to a good one', { five_hour: { utilization: 1 }, seven_day: { utilization: 200 } }],
    ['a null body', 'null'],
    ['HTML', '<html>Just a moment...</html>'],
  ])('refuses the whole answer on %s', async (_name, body) => {
    answer(() => json(body));
    connections = [connection()];
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    budgetModule.start!({} as never);
    await pollProviderQuota();
    await budgetModule.stop!();
    expect(getProviderRead('c1')).toBeUndefined();
    expect(log.mock.calls).toEqual([['[quota] connection c1: invalid_response']]);
  });

  it.each<[string, unknown]>([['an empty object', {}], ['an array', []]])('refuses %s as a read with no window', async (_name, body) => {
    answer(() => json(body));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    budgetModule.start!({} as never);
    await pollProviderQuota();
    await budgetModule.stop!();
    expect(getProviderRead('c1')).toBeUndefined();
    expect(log.mock.calls).toEqual([['[quota] connection c1: invalid_response']]);
  });

  it('asks the connection endpoint, without following redirects', async () => {
    answer(() => json(usage()));
    const signal = new AbortController().signal;
    await anthropicQuotaReader.read(connection({ endpoint: 'http://mock:9/anthropic//' }), signal);
    expect(fetchMock).toHaveBeenCalledWith('http://mock:9/anthropic/api/oauth/usage', {
      headers: { Authorization: `Bearer ${ACCESS}`, 'anthropic-beta': 'oauth-2025-04-20' }, redirect: 'error', signal,
    });
    await read();
    expect(fetchMock.mock.calls[1]![0]).toBe('https://api.anthropic.com/api/oauth/usage');
  });

  it.each<[number, unknown, ProviderReadError]>([
    [401, { error: { message: 'revoked' } }, 'auth'],
    [403, { error: { details: { error_code: 'oauth_scope_insufficient' } } }, 'scope'],
    [403, { error: { message: 'OAuth token does not meet scope requirement user:profile' } }, 'scope'],
    [403, { error: { message: 'forbidden' } }, 'auth'],
    [429, {}, 'rate_limited'],
    [500, 'oops', 'network'],
    [503, 'oops', 'network'],
    [404, {}, 'invalid_response'],
  ])('answers %i %j as %s', async (status, body, category) => {
    answer(() => json(body, status));
    await expect(read()).rejects.toMatchObject({ category });
    expect(gets()).toHaveLength(1);
  });

  it('an unreadable credential is auth, with no call', async () => {
    await expect(read(connection({ credentials: {} }))).rejects.toMatchObject({ category: 'auth' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('after a 401 it refreshes once and retries with the new token', async () => {
    connections = [refreshable()];
    answer(
      () => json({}, 401),
      () => json({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 3600 }),
      () => json(usage()),
    );
    expect((await read(connections[0]!))[0]).toMatchObject({ used: 42 });
    expect(gets().map(c => (c[1] as { headers: Record<string, string> }).headers['Authorization'])).toEqual([`Bearer ${ACCESS}`, `Bearer ${NEW_ACCESS}`]);
    expect(posts()).toHaveLength(1);
  });

  it('a 401 twice is auth: two reads and one refresh', async () => {
    connections = [refreshable()];
    answer(() => json({}, 401), () => json({ access_token: NEW_ACCESS, expires_in: 3600 }), () => json({}, 401));
    await expect(read(connections[0]!)).rejects.toMatchObject({ category: 'auth' });
    expect(gets()).toHaveLength(2);
    expect(posts()).toHaveLength(1);
  });

  it('a refresh that fails is auth', async () => {
    connections = [refreshable()];
    answer(() => json({}, 401), () => json({}, 400));
    await expect(read(connections[0]!)).rejects.toMatchObject({ category: 'auth' });
    expect(gets()).toHaveLength(1);
  });
});

describe('anthropic quota reads, end to end (ROUT-1377)', () => {
  const model = { id: 'opus', connectionId: 'c1', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 100, providerWindow: 'unified-5h' }] };
  const router = { id: 'r1', models: [{ modelId: 'opus' }] };
  const windows = async () => Object.fromEntries((await getConnectionQuotaWindows('c1')).map(w => [w.window, w]));
  const headers = (pct: number) => ({ 'anthropic-ratelimit-unified-5h-utilization': String(pct / 100), 'anthropic-ratelimit-unified-5h-reset': String(Date.parse(RESET_5H) / 1000) });
  const advance = async (sec: number) => { vi.setSystemTime(Date.now() + sec * 1000); await pollProviderQuota(); };

  beforeEach(() => { instances = [model]; routers = [router]; budgetModule.start!({} as never); });
  afterEach(() => budgetModule.stop!());

  it('shows percentage, reset and origin provider, then the new value at the next read', async () => {
    answer(() => json(usage(42, 17)), () => json(usage(55, 18)));
    await pollProviderQuota();
    expect(await windows()).toMatchObject({
      'unified-5h': { origin: 'provider', used: 42, limit: 100, unit: 'percent', resetsAt: new Date(RESET_5H).toISOString() },
      'unified-7d': { origin: 'provider', used: 17, resetsAt: new Date(RESET_7D).toISOString() },
    });
    const [snap] = await getLimitUsageSnapshot(model as unknown as ModelConfig, router as unknown as RouterConfig);
    expect(snap).toMatchObject({ current: 42, source: 'provider', quotaSource: 'provider' });
    await advance(60);
    expect((await windows())['unified-5h']).toMatchObject({ origin: 'provider', used: 55 });
  });

  it.each<[string, () => Response, ProviderReadError]>([
    ['the endpoint is down', () => json('', 500), 'network'],
    ['the token is refused', () => json({}, 403), 'auth'],
    ['the scope is missing', () => json({ error: 'user:profile' }, 403), 'scope'],
    ['the endpoint is rate limited', () => json({}, 429), 'rate_limited'],
    ['the answer is not JSON', () => json('<html></html>'), 'invalid_response'],
  ])('keeps the value until it expires, then falls back to the headers when %s', async (_name, failure, category) => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordProviderQuota('c1', headers(30));
    answer(() => json(usage(42)), failure);
    vi.setSystemTime(NOW + 1000);
    await pollProviderQuota();
    await advance(60);
    expect((await windows())['unified-5h']).toMatchObject({ origin: 'provider', used: 42, stale: false });
    await advance(180);
    expect((await windows())['unified-5h']).toMatchObject({ origin: 'header', used: 30, stale: true });
    expect(providerReadStatus(connections[0]!).errorCategory).toBe(category);
    expect(log.mock.calls).toEqual([[`[quota] connection c1: ${category}`]]);
  });

  it('a token that stays refused is asked less and less, up to every 15 minutes, with one log line', async () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer(() => json({}, 403));
    await pollProviderQuota();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      const wait = (Date.parse(providerReadStatus(connections[0]!).nextReadAt!) - Date.now()) / 1000;
      waits.push(wait);
      await advance(wait);
    }
    expect(waits).toEqual([60, 120, 240, 480, 900, 900]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each([['no quota', undefined], ['provider read off', { provider: { enabled: false } }]])('makes no call for a connection with %s', async (_name, quota) => {
    const { quota: _drop, ...base } = connection();
    connections = [quota ? { ...base, quota } : base];
    await pollProviderQuota();
    await advance(600);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no token in the log, the store or the quota answer, before and after a refresh', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    connections = [refreshable()];
    answer(
      () => json({}, 401),
      () => json({ access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 86_400 }),
      () => json(usage()),
      () => json(`denied ${NEW_ACCESS} ${NEW_REFRESH}`, 403),
    );
    await pollProviderQuota();
    await advance(60);
    const seen = JSON.stringify([
      spies.flatMap(s => s.mock.calls),
      [...allProviderReads()].map(([id, r]) => [id, r.readAt, [...r.windows], [...r.history]]),
      await getConnectionQuotaWindows('c1'),
      providerReadStatus(connections[0]!),
    ]);
    for (const secret of [ACCESS, REFRESH, NEW_ACCESS, NEW_REFRESH]) expect(seen).not.toContain(secret);
    expect(seen).toContain('unified-5h');
  });
});

describe('weekly ceiling on provider reads (ROUT-1364)', () => {
  const capped = { id: 'opus', connectionId: 'c1', limits: [{ metric: 'calls', windowType: 'period', period: 'weekly', value: 100, providerWindow: 'unified-7d', providerMaxPercent: 90 }] };
  const free = { id: 'other', connectionId: 'c2' };
  const router = { id: 'r1', models: [{ modelId: 'opus' }, { modelId: 'other' }] } as unknown as RouterConfig;
  const allowed = (model: object = capped) => isAllowed(model as ModelConfig, router);
  const nextRead = async () => { vi.setSystemTime(Date.now() + 60_000); await pollProviderQuota(); };
  const reserve = () => quotaReservePolicy({
    request: {} as never, routerId: 'r1', config: { reservePercent: 10 },
    candidates: [{ model: { id: 'opus', connectionId: 'c1' } }, { model: free }] as never,
  } as PolicyInput);

  beforeEach(() => { instances = [capped, free]; routers = [router]; budgetModule.start!({} as never); });
  afterEach(() => budgetModule.stop!());

  it('stops the model when the provider reports 91% of the week', async () => {
    answer(() => json(usage(10, 91)));
    await pollProviderQuota();
    const [snap] = await getLimitUsageSnapshot(capped as unknown as ModelConfig, router);
    expect(snap).toMatchObject({ value: 90, current: 91, remaining: -1, quotaSource: 'provider' });
    expect(await allowed()).toBe(false);
    expect(await allowed(free)).toBe(true);
  });

  it('lets it through at 89% and stops it at the next read', async () => {
    answer(() => json(usage(10, 89)), () => json(usage(10, 91)));
    await pollProviderQuota();
    expect(await allowed()).toBe(true);
    await nextRead();
    expect(await allowed()).toBe(false);
  });

  it('keeps serving when the usage endpoint goes down', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer(() => json('', 500));
    await pollProviderQuota();
    expect(gets()).toHaveLength(1);
    expect(await allowed()).toBe(true);
  });

  it.each([[89, false], [91, true]])('quota-reserve at %i%% of the week: moved down %s', async (week, demoted) => {
    answer(() => json(usage(10, week)));
    await pollProviderQuota();
    const result = await reserve();
    expect(result.routing[0]).toMatchObject({ model: 'opus', demoted, quota_source: 'provider' });
    expect(result.demotes).toEqual(demoted ? ['opus'] : undefined);
  });

  it('without quota.provider nothing changes', async () => {
    const { quota: _drop, ...off } = connection();
    connections = [off];
    answer(() => json(usage(10, 91)));
    await pollProviderQuota();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await allowed()).toBe(true);
    const [snap] = await getLimitUsageSnapshot(capped as unknown as ModelConfig, router);
    expect(snap!.quotaSource).not.toBe('provider');
  });
});
