import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ModelConfig, ResilienceFault } from '@routerly/shared'

let connections: unknown[] = []
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(async (name: string) => (name === 'connections' ? connections : [])) }))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))

import { emitEvent } from '../notifications/emitter.js'
import { clearProviderQuota, forgetProviderQuota, recordProviderQuota, recordProviderRead, restoreProviderQuota } from './provider-quota.js'
import { flushConnectionQuotaAlerts, onProviderLimitPause, resetConnectionQuotaAlerts } from './connection-quota-alerts.js'

const A = 'anthropic-ratelimit-'
const NOW = Date.parse('2026-12-08T10:00:00Z')
const RESET1 = NOW + 3 * 3_600_000
const RESET2 = RESET1 + 5 * 3_600_000
const sec = (ms: number) => String(ms / 1000)
const h5 = (pct: number, reset = RESET1) => ({ [`${A}unified-5h-utilization`]: String(pct / 100), [`${A}unified-5h-reset`]: sec(reset) })
const conn = (alertAt?: number[]) => ({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude Max', credentials: {}, enabled: true, ...(alertAt ? { quota: { alertAt } } : {}) })
const model = { id: 'claude-opus', connectionId: 'c1' } as unknown as ModelConfig

async function read(headers: Record<string, string>, modelId?: string) {
  recordProviderQuota('c1', headers, modelId)
  await flushConnectionQuotaAlerts()
}
async function pause(fault: ResilienceFault) {
  onProviderLimitPause(model, fault)
  await flushConnectionQuotaAlerts()
}
const calls = () => vi.mocked(emitEvent).mock.calls.map(c => ({ event: c[0], severity: c[1], ...(c[2] as Record<string, unknown>) }))
const events = () => calls().map(c => c.event)
const rejected = (resetAt = RESET1, window = 'unified-5h'): ResilienceFault => ({ category: 'rate-limit', resetAt, window, origin: 'provider', reason: 'provider-limit' })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(NOW)
  connections = [conn([50, 80])]
})
afterEach(() => {
  resetConnectionQuotaAlerts()
  clearProviderQuota()
  vi.mocked(emitEvent).mockClear()
  vi.useRealTimers()
})

describe('connection quota alerts: thresholds (ROUT-1294)', () => {
  it('55%, 85%, 90% with [50,80]: one alert at 50, one at 80, nothing at 90', async () => {
    await read(h5(55))
    await read(h5(85))
    await read(h5(90))
    expect(calls()).toEqual([
      expect.objectContaining({ event: 'budget.quota_threshold_reached', severity: 'warning', threshold: 50, pct: 55 }),
      expect.objectContaining({ event: 'budget.quota_threshold_reached', severity: 'warning', threshold: 80, pct: 85 }),
    ])
  })

  it('details carry the connection, the window, numbers only; no modelId on a connection window', async () => {
    await read(h5(55), 'claude-opus')
    expect(vi.mocked(emitEvent).mock.calls[0]![2]).toEqual({
      connectionId: 'c1', connectionLabel: 'Claude Max', providerId: 'anthropic-oauth', window: 'unified-5h',
      pct: 55, threshold: 50, resetsAt: new Date(RESET1).toISOString(), source: 'provider',
    })
  })

  it('a reading crossing two thresholds sends one alert with the higher', async () => {
    await read(h5(20))
    await read(h5(85))
    expect(calls()).toEqual([expect.objectContaining({ event: 'budget.quota_threshold_reached', threshold: 80 })])
  })

  it('a reading going down and up again in the same period does not repeat a threshold', async () => {
    await read(h5(55))
    await read(h5(40))
    await read(h5(60))
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('a family window names the model that produced it', async () => {
    await read({ [`${A}unified-7d_opus-utilization`]: '0.6', [`${A}unified-7d_opus-reset`]: sec(RESET1) }, 'claude-opus')
    expect(calls()).toEqual([expect.objectContaining({ window: 'unified-7d_opus', modelId: 'claude-opus', threshold: 50 })])
  })

  it('per-minute API limits (requests, tokens) never alert', async () => {
    await read({ [`${A}requests-limit`]: '100', [`${A}requests-remaining`]: '1', [`${A}requests-reset`]: new Date(NOW + 60_000).toISOString() })
    expect(events()).toEqual([])
  })

  it('a threshold added while the window is already past it waits for the next period', async () => {
    connections = [conn([90])]
    await read(h5(95))
    expect(events()).toEqual(['budget.quota_threshold_reached'])
    connections = [conn([90, 50])]
    await read(h5(96))
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('AC5: after a restore at 85% with [80], a reading at 86% sends nothing', async () => {
    connections = [conn([80])]
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 85, resetsAt: new Date(RESET1), readAt: NOW - 60_000 })
    await read(h5(86))
    expect(events()).toEqual([])
  })
})

describe('connection quota alerts: off by default (L12)', () => {
  it.each([[undefined], [[]]])('alertAt %j: no event at all, not even exhaustion or reset', async (alertAt) => {
    connections = [conn(alertAt)]
    await read(h5(55))
    await read(h5(85))
    await pause(rejected())
    await read(h5(10, RESET2))
    vi.setSystemTime(RESET2 + 1000)
    await vi.runAllTimersAsync()
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual([])
  })

  it('quota.header false (limit headers not read) sends nothing even with alertAt (ROUT-1091)', async () => {
    connections = [{ ...conn(), quota: { header: false, alertAt: [50, 80] } }]
    await read(h5(55))
    await read(h5(85))
    await pause(rejected())
    await read(h5(10, RESET2))
    vi.setSystemTime(RESET2 + 1000)
    await vi.runAllTimersAsync()
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual([])
  })

  it('an unknown connection or a model without connection sends nothing', async () => {
    connections = []
    await read(h5(90))
    onProviderLimitPause({ id: 'x' } as ModelConfig, rejected())
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual([])
  })
})

describe('connection quota alerts: exhaustion and reset', () => {
  it('three concurrent rejected 429s: one quota_exhausted', async () => {
    await read(h5(90))
    vi.mocked(emitEvent).mockClear()
    for (let i = 0; i < 3; i++) onProviderLimitPause(model, rejected(RESET1 + i * 1000))
    await flushConnectionQuotaAlerts()
    expect(calls()).toEqual([expect.objectContaining({
      event: 'budget.quota_exhausted', severity: 'critical', window: 'unified-5h', pct: 100, resetsAt: new Date(RESET1).toISOString(),
    })])
  })

  it('a 429 without provider data (doubling) or a non-limit fault is not an exhaustion', async () => {
    await pause({ category: 'rate-limit', retryAfterMs: 1000 })
    await pause({ category: 'server' })
    expect(events()).toEqual([])
  })

  it('a family window pause and its model pause each alert once', async () => {
    await pause({ ...rejected(RESET1, 'unified-5h'), modelPause: rejected(RESET2, 'unified-7d_opus') })
    await pause({ ...rejected(RESET2, 'unified-7d_opus'), scope: 'model' })
    expect(calls()).toEqual([
      expect.objectContaining({ event: 'budget.quota_exhausted', window: 'unified-5h' }),
      expect.objectContaining({ event: 'budget.quota_exhausted', window: 'unified-7d_opus', modelId: 'claude-opus' }),
    ])
    expect(calls()[0]).not.toHaveProperty('modelId')
  })

  it('a reading of the next period after an alert sends quota_reset once, then counts from zero', async () => {
    await read(h5(85))
    await pause(rejected())
    await read(h5(10, RESET2))
    await read(h5(12, RESET2))
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_exhausted', 'budget.quota_reset'])
    expect(calls()[2]).toMatchObject({ severity: 'info', window: 'unified-5h', resetsAt: new Date(RESET1).toISOString() })
    // Same details as the timer's reset: no percentage of the new period.
    expect(calls()[2]).not.toHaveProperty('pct')
    await read(h5(60, RESET2))
    expect(events().at(-1)).toBe('budget.quota_threshold_reached')
    expect(calls().at(-1)).toMatchObject({ threshold: 50 })
  })

  it('a reset a few seconds later (jitter under 60 s) is the same period', async () => {
    await read(h5(55))
    await read(h5(85, RESET1 + 30_000))
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_threshold_reached'])
  })

  it('no reset when the previous period never reached a threshold', async () => {
    await read(h5(30))
    await read(h5(10, RESET2))
    expect(events()).toEqual([])
  })

  it('after a restart the restored reading above the lowest threshold still gets its reset', async () => {
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 85, resetsAt: new Date(RESET1), readAt: NOW - 60_000 })
    await read(h5(5, RESET2))
    expect(events()).toEqual(['budget.quota_reset'])
  })

  it('after a restart, readings of the same period keep the restored alert: the next period still gets its reset', async () => {
    connections = [conn([80])]
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 85, resetsAt: new Date(RESET1), readAt: NOW - 60_000 })
    await read(h5(86))
    expect(events()).toEqual([])
    await read(h5(5, RESET2))
    await read(h5(6, RESET2))
    expect(events()).toEqual(['budget.quota_reset'])
  })

  it('after a restart, a reading of the same period arms the reset timer of the restored alert', async () => {
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 60, resetsAt: new Date(RESET1), readAt: NOW - 60_000 })
    await read(h5(61))
    await vi.advanceTimersByTimeAsync(RESET1 - NOW + 1)
    await flushConnectionQuotaAlerts()
    await read(h5(5, RESET2))
    expect(events()).toEqual(['budget.quota_reset'])
  })

  it('a restored reading under the lowest threshold gives no reset after later readings', async () => {
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 40, resetsAt: new Date(RESET1), readAt: NOW - 60_000 })
    await read(h5(45))
    await read(h5(5, RESET2))
    expect(events()).toEqual([])
  })

  it('without traffic the reset comes at the reset time, and the next reading does not repeat it', async () => {
    await read(h5(85))
    vi.setSystemTime(RESET1 + 1)
    await vi.advanceTimersByTimeAsync(RESET1 - NOW + 1)
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_reset'])
    expect(calls()[1]).toMatchObject({ resetsAt: new Date(RESET1).toISOString() })
    expect(calls()[1]).not.toHaveProperty('pct')
    await read(h5(3, RESET2))
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_reset'])
  })

  it('an exhaustion without readings (overall window) is reset by the timer', async () => {
    await pause(rejected(RESET1, 'five_hour'))
    await vi.advanceTimersByTimeAsync(RESET1 - NOW + 1)
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_exhausted', 'budget.quota_reset'])
    // The overall claim names a connection window: no model in the details.
    expect(calls()[0]).not.toHaveProperty('modelId')
    expect(calls()[1]).not.toHaveProperty('modelId')
  })

  it('a slow event sink does not hold back the next evaluation', async () => {
    let release!: () => void
    vi.mocked(emitEvent).mockImplementationOnce(() => new Promise<void>(r => { release = r }))
    await read(h5(55))
    await read(h5(85))
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_threshold_reached'])
    release()
  })

  it('a deleted connection drops its pending reset', async () => {
    await read(h5(85))
    forgetProviderQuota('c1')
    await vi.advanceTimersByTimeAsync(RESET1 - NOW + 1)
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('a threshold added while the window is already past it gives no reset at the next period', async () => {
    connections = [conn()]
    await read(h5(85))
    connections = [conn([80])]
    await read(h5(86))
    await read(h5(5, RESET2))
    expect(events()).toEqual([])
  })

  it('an exhaustion seen without alertAt, thresholds set later in the same period: no reset at the next period', async () => {
    connections = [conn()]
    await read(h5(100))
    await pause(rejected())
    connections = [conn([80])]
    await read(h5(100))
    await read(h5(5, RESET2))
    expect(events()).toEqual([])
  })

  it('the reset timer re-reads the thresholds: removed in the meantime, no reset', async () => {
    await read(h5(85))
    connections = [conn([])]
    await vi.advanceTimersByTimeAsync(RESET1 - NOW + 1)
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('two readings recorded together over the same threshold give one alert', async () => {
    recordProviderQuota('c1', h5(55))
    recordProviderQuota('c1', h5(56))
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('a config read that fails sends nothing and throws nothing on the request path', async () => {
    const { readConfig } = await import('../config/loader.js')
    vi.mocked(readConfig).mockRejectedValueOnce(new Error('EIO'))
    expect(() => recordProviderQuota('c1', h5(55))).not.toThrow()
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual([])
    await read(h5(85))
    expect(calls()).toEqual([expect.objectContaining({ threshold: 80 })])
  })

  it('a failing event sink does not stop later alerts', async () => {
    vi.mocked(emitEvent).mockRejectedValueOnce(new Error('sink down'))
    await read(h5(55))
    await read(h5(85))
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_threshold_reached'])
  })
})

describe('connection quota alerts: provider reads (ROUT-1362)', () => {
  const quota = (over: Record<string, unknown> = {}) => [{ ...conn(), quota: { alertAt: [80], provider: { enabled: true }, ...over } }]
  const window = (pct: number, reset = RESET1, name = 'unified-5h') => ({ window: name, unit: 'percent' as const, limit: 100, used: pct, resetsAt: new Date(reset).toISOString() })
  async function provider(pct: number, reset = RESET1) {
    recordProviderRead('c1', [window(pct, reset)])
    await flushConnectionQuotaAlerts()
    vi.advanceTimersByTime(1000)
  }
  const header = async (pct: number, reset = RESET1) => { await read(h5(pct, reset)); vi.advanceTimersByTime(1000) }

  it('the provider alone (headers off) crosses thresholds and announces the reset', async () => {
    connections = quota({ header: false })
    await provider(70)
    await header(99)
    await provider(85)
    expect(calls()).toEqual([expect.objectContaining({ event: 'budget.quota_threshold_reached', threshold: 80, pct: 85, source: 'provider' })])
    vi.setSystemTime(RESET1 + 1000)
    await vi.runAllTimersAsync()
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_reset'])
  })

  it('header 85 then provider 86 with threshold 80 = one alert', async () => {
    connections = quota()
    await header(85)
    await provider(86)
    await header(87)
    expect(events()).toEqual(['budget.quota_threshold_reached'])
  })

  it('a new period seen by both = one reset, a lagging reading of the old one is ignored', async () => {
    connections = quota()
    await header(90)
    await provider(90)
    await header(5, RESET2)
    await provider(90)       // the endpoint still answers with the old period
    await header(10, RESET2)
    await provider(12, RESET2)
    await header(85, RESET2)
    await provider(86, RESET2)
    expect(events()).toEqual(['budget.quota_threshold_reached', 'budget.quota_reset', 'budget.quota_threshold_reached'])
  })

  it('headers off and the provider off: no alert, as before', async () => {
    connections = quota({ header: false, provider: { enabled: false } })
    await header(99)
    await provider(99)
    expect(events()).toEqual([])
  })

  it('per-minute windows and windows without a reset never alert', async () => {
    connections = quota()
    recordProviderRead('c1', [window(99, RESET1, 'requests'), { window: 'unified-7d', unit: 'percent', limit: 100, used: 99 }])
    await flushConnectionQuotaAlerts()
    expect(events()).toEqual([])
  })
})
