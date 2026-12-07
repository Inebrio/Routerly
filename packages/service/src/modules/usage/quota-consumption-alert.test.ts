import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import type { ModelInstance, ProviderConnection, RouterConfig, Settings, UsageRecord } from '@routerly/shared'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { appendUsageRecords, initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { evaluateQuotaAlerts, runQuotaAlerts } from './quota-consumption-alert.js'

/** The evaluator on real files (isolated ROUTERLY_HOME): usage history, claimed hours and the dashboard inbox. */

const connections = [{ id: 'c-sub', label: 'Sub', providerId: 'anthropic-oauth', enabled: true }] as unknown as ProviderConnection[]
const instances = [{ id: 'sub/claude', connectionId: 'c-sub' }] as unknown as ModelInstance[]
const router = (id: string, tokensPerHour = 100, enabled = true) =>
  ({ id, name: id, models: [], tokens: [], quotaConsumptionAlert: { tokensPerHour, enabled } }) as unknown as RouterConfig

let n = 0
const call = (routerId: string, at: string, inputTokens: number, over: Partial<UsageRecord> = {}) => ({
  id: `a${n++}`, timestamp: at, routerId, modelId: 'sub/claude', modelResolved: true, inputTokens, outputTokens: 0,
  cost: 0, latencyMs: 1, outcome: 'success', ...over,
}) as UsageRecord

const notified = async () => (await readConfig('notifications'))
  .filter(i => i.event === 'budget.quota_consumption_high')
  .map(i => i.details)
// The usage history only grows in a test file: every test works on a day of its own.
let day = 0
const stamp = (time: string) => `2026-03-${String(day).padStart(2, '0')}T${time}.000Z`
const at = (time: string) => new Date(stamp(time))

beforeEach(async () => {
  day++
  await initConfigDirs()
  await writeConfig('quotaAlertState', {})
  await writeConfig('notifications', [])
  await writeConfig('settings', { notifications: { channels: [{ id: 'inbox', name: 'Inbox', provider: 'dashboard' }] } } as unknown as Settings)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [router('r1')])
})
afterEach(() => { vi.restoreAllMocks() })

describe('quota consumption alert (ROUT-1062)', () => {
  it('notifies once per router and hour: more rounds, a restart, a changed or re-enabled alert', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 101)])
    expect((await evaluateQuotaAlerts(at('10:20:00')))[0]).toMatchObject({ state: 'high', tokens: 101 })
    await evaluateQuotaAlerts(at('10:21:00'))

    await writeConfig('routers', [router('r1', 100, false)])
    expect(await evaluateQuotaAlerts(at('10:22:00'))).toEqual([])
    await writeConfig('routers', [router('r1', 50)])
    await evaluateQuotaAlerts(at('10:23:00'))

    // Restart: fresh modules, the claimed hour comes from the file.
    vi.resetModules()
    const restarted = await import('./quota-consumption-alert.js')
    await restarted.evaluateQuotaAlerts(at('10:24:00'))

    expect(await notified()).toEqual([
      { routerId: 'r1', hour: stamp('10:00:00'), tokens: 101, tokensPerHour: 100, calls: 1, unknownTokenCalls: 0 },
    ])
    expect(JSON.parse(await readFile(CONFIG_PATHS.quotaAlertState, 'utf-8'))).toEqual({ r1: stamp('10:00:00') })
  })

  it('does not notify at the threshold exactly, and notifies the next hour again', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 100)])
    await evaluateQuotaAlerts(at('10:20:00'))
    expect(await notified()).toEqual([])
    await appendUsageRecords([call('r1', stamp('10:30:00'), 1), call('r1', stamp('11:10:00'), 500)])
    await evaluateQuotaAlerts(at('10:31:00'))
    await evaluateQuotaAlerts(at('11:20:00'))
    expect((await notified()).map(d => d.hour)).toEqual([stamp('10:00:00'), stamp('11:00:00')])
  })

  it('just after the turn of the hour judges the previous hour too, once', async () => {
    await appendUsageRecords([call('r1', stamp('10:59:59'), 200), call('r1', stamp('11:00:30'), 200)])
    await evaluateQuotaAlerts(at('11:01:00'))
    await evaluateQuotaAlerts(at('11:02:00'))
    expect((await notified()).map(d => d.hour)).toEqual([stamp('10:00:00'), stamp('11:00:00')])
  })

  it('after the current hour is notified the previous one is not repeated', async () => {
    await appendUsageRecords([call('r1', stamp('11:00:30'), 200)])
    await evaluateQuotaAlerts(at('11:01:00'))
    await appendUsageRecords([call('r1', stamp('10:59:00'), 200)])
    await evaluateQuotaAlerts(at('11:02:00'))
    expect((await notified()).map(d => d.hour)).toEqual([stamp('11:00:00')])
  })

  it('calls without a token count: unknown, nothing notified, nothing claimed', async () => {
    await appendUsageRecords([call('r1', stamp('10:10:00'), 0, { tokensUnknown: true })])
    expect((await evaluateQuotaAlerts(at('10:20:00')))[0]).toMatchObject({ state: 'unknown', tokens: null })
    expect(await notified()).toEqual([])
    expect(await readConfig('quotaAlertState')).toEqual({})
  })

  it('a call that failed upstream without usage is unknown, not zero: nothing notified, nothing claimed', async () => {
    await writeConfig('routers', [router('r1', 1_000_000)])
    await appendUsageRecords([call('r1', stamp('10:10:00'), 0, { outcome: 'error', errorMessage: 'upstream 500' })])
    expect((await evaluateQuotaAlerts(at('10:20:00')))[0]).toMatchObject({ state: 'unknown', tokens: null, unknownTokenCalls: 1 })
    expect(await notified()).toEqual([])
    expect(await readConfig('quotaAlertState')).toEqual({})
  })

  it('unreadable data is unknown with nothing claimed; the next round notifies', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await appendUsageRecords([call('r1', stamp('10:10:00'), 200)])
    await writeFile(CONFIG_PATHS.connections, '{ not json', { mode: 0o600 })
    expect(await evaluateQuotaAlerts(at('10:20:00'))).toEqual([expect.objectContaining({ state: 'unknown', tokens: null })])
    expect(await notified()).toEqual([])
    expect(log).toHaveBeenCalled()
    await writeConfig('connections', connections)
    await evaluateQuotaAlerts(at('10:21:00'))
    expect(await notified()).toHaveLength(1)
  })

  it('an unreadable alert state notifies nothing instead of notifying again and again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await appendUsageRecords([call('r1', stamp('10:10:00'), 200)])
    await writeFile(CONFIG_PATHS.quotaAlertState, '{ not json', { mode: 0o600 })
    await evaluateQuotaAlerts(at('10:20:00'))
    expect(await notified()).toEqual([])
  })

  it('judges every enabled router on its own and drops the state of a deleted one', async () => {
    await writeConfig('routers', [router('r1'), router('r2')])
    await appendUsageRecords([call('r1', stamp('10:10:00'), 200), call('r2', stamp('10:10:00'), 200)])
    await evaluateQuotaAlerts(at('10:20:00'))
    expect((await notified()).map(d => d.routerId).sort()).toEqual(['r1', 'r2'])
    await writeConfig('routers', [router('r2')])
    await appendUsageRecords([call('r2', stamp('11:10:00'), 200)])
    await evaluateQuotaAlerts(at('11:20:00'))
    expect(await readConfig('quotaAlertState')).toEqual({ r2: stamp('11:00:00') })
  })

  it('reads nothing but the routers while no alert is enabled', async () => {
    await writeConfig('routers', [router('r1', 1, false), { id: 'plain', name: 'plain', models: [], tokens: [] } as unknown as RouterConfig])
    await writeFile(CONFIG_PATHS.connections, '{ not json', { mode: 0o600 })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await evaluateQuotaAlerts(at('10:20:00'))).toEqual([])
    expect(log).not.toHaveBeenCalled()
  })

  it('the periodic run never overlaps itself and never throws', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: at('10:20:00') })
    try {
      await appendUsageRecords([call('r1', stamp('10:10:00'), 200)])
      await Promise.all([runQuotaAlerts(), runQuotaAlerts()])
      expect(await notified()).toHaveLength(1)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await writeFile(CONFIG_PATHS.routers, '{ not json', { mode: 0o600 })
      await expect(runQuotaAlerts()).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
