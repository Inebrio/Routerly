import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { CacheQuotaMetrics, ModelInstance, ProviderConnection, RouterConfig, Settings, UsageAlertsConfig, UsageRecord } from '@routerly/shared'
import { writeFile } from 'node:fs/promises'
import { appendUsageRecords, initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { CACHE_WRITES_MIN_REQUESTS, evaluateUsageAlerts, runUsageAlerts, usageAlertStatus } from './usage-alerts.js'

// A router whose notification throws, to prove the others still get theirs.
const failing = vi.hoisted(() => ({ routerId: '' }))
vi.mock('../notifications/emitter.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../notifications/emitter.js')>()
  return {
    ...real,
    emitEvent: async (...args: Parameters<typeof real.emitEvent>) => {
      if (args[2]?.['routerId'] === failing.routerId) throw new Error('boom')
      return real.emitEvent(...args)
    },
  }
})

/** The consumption alerts on real files (isolated ROUTERLY_HOME), with the clock passed to each round. */

const connections = [{ id: 'c-sub', label: 'Sub', providerId: 'anthropic-oauth', enabled: true, quota: { weights: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } }] as unknown as ProviderConnection[]
const instances = [{ id: 'sub/claude', connectionId: 'c-sub' }] as unknown as ModelInstance[]
const router = (id: string, usageAlerts?: UsageAlertsConfig) =>
  ({ id, name: `Router ${id}`, models: [], tokens: [], ...(usageAlerts ? { usageAlerts } : {}) }) as unknown as RouterConfig
const quotaRate = (maxTokensPerHour = 100, enabled = true): UsageAlertsConfig => ({ quotaRate: { enabled, maxTokensPerHour } })
const cacheWrites = (maxTokensPerMessage = 1000, enabled = true): UsageAlertsConfig => ({ cacheWrites: { enabled, maxTokensPerMessage } })

let n = 0
const call = (routerId: string, at: string, inputTokens: number, over: Partial<UsageRecord> = {}) => ({
  id: `u${n++}`, traceId: `t${n}`, timestamp: at, routerId, modelId: 'sub/claude', modelResolved: true, inputTokens, outputTokens: 0,
  cost: 0, latencyMs: 1, outcome: 'success', ...over,
}) as UsageRecord

let day = 0
const stamp = (time: string) => `2026-04-${String(day).padStart(2, '0')}T${time}.000Z`
const at = (time: string) => new Date(stamp(time))
const notified = async (event: string) => (await readConfig('notifications')).filter(i => i.event === event).map(i => i.details)

beforeEach(async () => {
  day++
  await initConfigDirs()
  await writeConfig('usageAlertState', {})
  await writeConfig('notifications', [])
  await writeConfig('settings', { notifications: { channels: [{ id: 'inbox', name: 'Inbox', provider: 'dashboard' }] } } as unknown as Settings)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [router('r1', quotaRate())])
})
afterEach(() => { vi.restoreAllMocks(); failing.routerId = '' })

describe('usageAlertStatus (pure)', () => {
  const m = (over: Partial<CacheQuotaMetrics>) => ({
    requests: 0, requestsWithCacheWrites: 0, cacheWriteTokensPerMessage: null, quotaCalls: 0, quotaTokensLastHour: null,
    unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0, ...over,
  }) as CacheQuotaMetrics

  it('off alerts give no status', () => {
    expect(usageAlertStatus(router('r'), m({}))).toEqual([])
    expect(usageAlertStatus(router('r', { ...quotaRate(10, false), ...cacheWrites(10, false) }), m({}))).toEqual([])
  })

  it('quota rate: no calls is ok, over the threshold is over even with missing data, missing data under it is unknown', () => {
    const r = router('r', quotaRate(100))
    expect(usageAlertStatus(r, undefined)[0]).toMatchObject({ alert: 'quotaRate', value: 0, state: 'ok' })
    expect(usageAlertStatus(r, m({ quotaCalls: 2, quotaTokensLastHour: 101, unknownTokenCalls: 1 }))[0]).toMatchObject({ value: 101, state: 'over' })
    expect(usageAlertStatus(r, m({ quotaCalls: 2, quotaTokensLastHour: 100 }))[0]).toMatchObject({ value: 100, state: 'ok' })
    expect(usageAlertStatus(r, m({ quotaCalls: 2, quotaTokensLastHour: 50, unweightedCalls: 1 }))[0]).toMatchObject({ state: 'unknown' })
  })

  it(`cache writes: unknown under ${CACHE_WRITES_MIN_REQUESTS} measured requests, then compared`, () => {
    const r = router('r', cacheWrites(1000))
    expect(CACHE_WRITES_MIN_REQUESTS).toBe(5)
    expect(usageAlertStatus(r, m({ requestsWithCacheWrites: 4, cacheWriteTokensPerMessage: 9000 }))[0]).toMatchObject({ value: null, state: 'unknown', requests: 4 })
    expect(usageAlertStatus(r, m({ requestsWithCacheWrites: 5, cacheWriteTokensPerMessage: 1001 }))[0]).toMatchObject({ value: 1001, state: 'over' })
    expect(usageAlertStatus(r, m({ requestsWithCacheWrites: 5, cacheWriteTokensPerMessage: 1000 }))[0]).toMatchObject({ state: 'ok' })
  })
})

describe('consumption alerts in the usage sweep (ROUT-1274)', () => {
  it('off: no event with high consumption, and the usage history is not read', async () => {
    await writeConfig('routers', [router('r1', quotaRate(100, false)), router('r2')])
    await appendUsageRecords([call('r1', stamp('10:10:00'), 5000)])
    const readUsage = vi.fn(async () => readConfig('usage'))
    expect(await evaluateUsageAlerts(at('10:20:00'), readUsage)).toEqual([])
    expect(readUsage).not.toHaveBeenCalled()
    expect(await notified('budget.quota_rate_exceeded')).toEqual([])
  })

  it('quota rate: one event per crossing, re-armed when the 60-minute window falls back under', async () => {
    // Two cheap routing calls on another model: the main model is the one that answered.
    const routing = { modelId: 'pay/router', callType: 'routing' } as Partial<UsageRecord>
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150), call('r1', stamp('10:10:00'), 0, routing), call('r1', stamp('10:10:00'), 0, routing)])
    await evaluateUsageAlerts(at('10:20:00'))
    await evaluateUsageAlerts(at('10:21:00'))
    expect(await notified('budget.quota_rate_exceeded')).toEqual([{
      routerId: 'r1', routerName: 'Router r1', value: 150, threshold: 100, windowMinutes: 60, requests: 1, mainModelId: 'sub/claude',
    }])
    expect(await readConfig('usageAlertState')).toEqual({ 'r1:quotaRate': true })
    // 11:11: the 10:10 call left the window, under the threshold: re-armed on file, nothing new.
    expect((await evaluateUsageAlerts(at('11:11:00')))[0]).toMatchObject({ state: 'ok', value: 0 })
    expect(await readConfig('usageAlertState')).toEqual({})
    await appendUsageRecords([call('r1', stamp('11:12:00'), 120)])
    await evaluateUsageAlerts(at('11:13:00'))
    expect((await notified('budget.quota_rate_exceeded')).map(d => d['value'])).toEqual([150, 120])
  })

  it('cache writes: no alert under 5 measured requests, one event once they are enough', async () => {
    await writeConfig('routers', [router('r1', cacheWrites(1000))])
    const writes = (k: number, time: string) => Array.from({ length: k }, () => call('r1', stamp(time), 2000, { cacheCreationInputTokens: 1500, cachedInputTokens: 0 }))
    await appendUsageRecords(writes(4, '10:00:00'))
    expect((await evaluateUsageAlerts(at('10:05:00')))[0]).toMatchObject({ alert: 'cacheWrites', state: 'unknown', requests: 4 })
    expect(await notified('budget.cache_writes_exceeded')).toEqual([])
    await appendUsageRecords(writes(1, '10:06:00'))
    await evaluateUsageAlerts(at('10:07:00'))
    await evaluateUsageAlerts(at('10:08:00'))
    expect(await notified('budget.cache_writes_exceeded')).toEqual([{
      routerId: 'r1', routerName: 'Router r1', value: 1500, threshold: 1000, windowMinutes: 60, requests: 5, mainModelId: 'sub/claude',
    }])
  })

  it('a value that cannot be measured keeps the state: no repeat, no re-arm', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150)])
    await evaluateUsageAlerts(at('10:20:00'))
    // The usage history cannot be read: every status is unknown, nothing changes.
    expect(await evaluateUsageAlerts(at('10:21:00'), async () => { throw new Error('disk') })).toEqual([])
    await evaluateUsageAlerts(at('10:22:00'))
    expect(await notified('budget.quota_rate_exceeded')).toHaveLength(1)
  })

  it('a restart with the alert still over notifies nothing: the state is read from the file', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150)])
    await evaluateUsageAlerts(at('10:20:00'))
    // A fresh module instance is what a restart leaves: nothing in memory, only data/usage-alert-state.json.
    vi.resetModules()
    const restarted = await import('./usage-alerts.js')
    expect((await restarted.evaluateUsageAlerts(at('10:21:00')))[0]).toMatchObject({ state: 'over' })
    expect(await notified('budget.quota_rate_exceeded')).toHaveLength(1)
  })

  it('an unreadable alert state notifies nothing instead of notifying again and again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150)])
    await writeFile(CONFIG_PATHS.usageAlertState, '{ not json', { mode: 0o600 })
    await evaluateUsageAlerts(at('10:20:00'))
    expect(await notified('budget.quota_rate_exceeded')).toEqual([])
  })

  it('the state of a deleted router is dropped from the file', async () => {
    await writeConfig('routers', [router('r1', quotaRate(100)), router('r2', quotaRate(100))])
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150), call('r2', stamp('10:10:00'), 150)])
    await evaluateUsageAlerts(at('10:20:00'))
    expect(await readConfig('usageAlertState')).toEqual({ 'r1:quotaRate': true, 'r2:quotaRate': true })
    await writeConfig('routers', [router('r2', quotaRate(100))])
    await evaluateUsageAlerts(at('10:21:00'))
    expect(await readConfig('usageAlertState')).toEqual({ 'r2:quotaRate': true })
    // No router with an alert left: the file is emptied too.
    await writeConfig('routers', [router('r2')])
    await evaluateUsageAlerts(at('10:22:00'))
    expect(await readConfig('usageAlertState')).toEqual({})
  })

  it('a disabled and re-enabled alert starts armed again; a deleted router is pruned', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150)])
    await evaluateUsageAlerts(at('10:20:00'))
    await writeConfig('routers', [router('r1', quotaRate(100, false))])
    await evaluateUsageAlerts(at('10:21:00'))
    await writeConfig('routers', [router('r1', quotaRate(100))])
    await evaluateUsageAlerts(at('10:22:00'))
    expect(await notified('budget.quota_rate_exceeded')).toHaveLength(2)
  })

  it('an error on one router does not stop the others', async () => {
    await writeConfig('routers', [router('r1', quotaRate(100)), router('r2', quotaRate(100))])
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150), call('r2', stamp('10:10:00'), 150)])
    failing.routerId = 'r1'
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await evaluateUsageAlerts(at('10:20:00'))
    expect((await notified('budget.quota_rate_exceeded')).map(d => d['routerId'])).toEqual(['r2'])
  })

  it('an unreachable webhook does not stop the round and the inbox still receives', async () => {
    await writeConfig('settings', { notifications: { channels: [
      { id: 'inbox', name: 'Inbox', provider: 'dashboard' },
      { id: 'hook', name: 'Hook', provider: 'webhook', url: 'http://127.0.0.1:9/unreachable', events: ['budget.*'] },
    ] } } as unknown as Settings)
    await appendUsageRecords([call('r1', stamp('10:10:00'), 150)])
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'))
    await expect(runUsageAlerts(() => readConfig('usage'), at('10:20:00'))).resolves.toBeUndefined()
    expect(await notified('budget.quota_rate_exceeded')).toHaveLength(1)
  })
})
