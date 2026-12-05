import { describe, it, expect } from 'vitest'
import type { ModelInstance, ProviderConnection, RouterConfig, UsageRecord } from '@routerly/shared'
import { classifyQuotaRecords, quotaAlertStatus, quotaConsumption, quotaConsumptionRows, routersWithAlert, type RouterWithAlert } from './quota-consumption.js'

const connections = [
  { id: 'c-sub', providerId: 'anthropic-oauth', enabled: true },
  { id: 'c-pay', providerId: 'openai', enabled: true },
  { id: 'c-flag', providerId: 'openai', enabled: true, quotaBased: true },
  { id: 'c-off', providerId: 'anthropic-oauth', enabled: true, quotaBased: false },
  { id: 'c-disabled', providerId: 'anthropic-oauth', enabled: false },
] as unknown as ProviderConnection[]
const instances = [
  { id: 'sub/claude', connectionId: 'c-sub' },
  { id: 'pay/gpt', connectionId: 'c-pay' },
  { id: 'flag/gpt', connectionId: 'c-flag' },
  { id: 'off/claude', connectionId: 'c-off' },
  { id: 'dis/claude', connectionId: 'c-disabled' },
  { id: 'orphan/x', connectionId: 'c-gone' },
] as unknown as ModelInstance[]
const router = (id: string, over: Partial<RouterConfig> = {}) => ({ id, name: id, models: [], tokens: [], ...over }) as unknown as RouterConfig
const alerted = (tokensPerHour: number, enabled = true) => router('r1', { quotaConsumptionAlert: { tokensPerHour, enabled } }) as RouterWithAlert
const config = { instances, connections, routers: [router('r1'), router('pt', { kind: 'passthrough' })] }

const HOUR = new Date('2026-03-01T10:00:00.000Z')
let n = 0
const rec = (over: Record<string, unknown> = {}) => ({
  id: `u${n++}`, timestamp: '2026-03-01T10:15:00.000Z', routerId: 'r1', modelId: 'sub/claude', modelResolved: true,
  inputTokens: 80, outputTokens: 20, cost: 0, latencyMs: 1, outcome: 'success', ...over,
}) as UsageRecord

const status = (records: UsageRecord[], r = alerted(100)) => quotaAlertStatus(r, HOUR, classifyQuotaRecords(records, config))

describe('classifyQuotaRecords (ROUT-1062)', () => {
  it('keeps quota models: subscription, flag and disabled connection; leaves pay-per-use and quotaBased false out', () => {
    const out = classifyQuotaRecords(['sub/claude', 'flag/gpt', 'dis/claude', 'pay/gpt', 'off/claude'].map(modelId => rec({ modelId })), config)
    expect(out.quota.map(r => r.modelId)).toEqual(['sub/claude', 'flag/gpt', 'dis/claude'])
    expect(out.unclassified).toEqual([])
  })

  it('a deleted model or connection is unclassified, never zero', () => {
    const out = classifyQuotaRecords([rec({ modelId: 'gone/model' }), rec({ modelId: 'orphan/x' }), rec({ modelId: 'gone/priced', modelResolved: undefined, priceInput: 1 })], config)
    expect(out.quota).toEqual([])
    expect(out.unclassified).toHaveLength(3)
  })

  it('traffic that used no connection is outside the metric: client model strings, passthrough, no model', () => {
    const out = classifyQuotaRecords([
      rec({ modelId: 'whatever-the-client-sent', modelResolved: undefined }),
      rec({ routerId: 'pt', modelId: 'sub/claude', modelResolved: undefined }),
      rec({ modelId: 'unknown', modelResolved: undefined }),
    ], config)
    expect(out).toEqual({ quota: [], unclassified: [] })
  })

  it('counts a diverted passthrough call and a legacy record with `model` instead of `modelId`', () => {
    const out = classifyQuotaRecords([
      rec({ routerId: 'pt', routedBy: 'exception' }),
      rec({ modelId: undefined, model: 'sub/claude', modelResolved: undefined }),
    ], config)
    expect(out.quota).toHaveLength(2)
  })
})

describe('quotaConsumptionRows', () => {
  it('one row per UTC hour, router and token, routing calls included, cache never added twice', () => {
    const rows = quotaConsumptionRows([
      rec({ tokenId: 't1', cachedInputTokens: 50, cacheCreationInputTokens: 10 }),
      rec({ tokenId: 't1', callType: 'routing' }),
      rec({ timestamp: '2026-03-01T10:59:59.999Z' }),
      rec({ timestamp: '2026-03-01T11:00:00.000Z', tokenId: 't1', tokensUnknown: true, inputTokens: 0, outputTokens: 0 }),
    ])
    expect(rows).toEqual([
      { hour: '2026-03-01T11:00:00.000Z', routerId: 'r1', tokenId: 't1', calls: 1, inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0, unknownTokenCalls: 1 },
      { hour: '2026-03-01T10:00:00.000Z', routerId: 'r1', tokenId: null, calls: 1, inputTokens: 80, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 20, unknownTokenCalls: 0 },
      { hour: '2026-03-01T10:00:00.000Z', routerId: 'r1', tokenId: 't1', calls: 2, inputTokens: 160, cachedInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 40, unknownTokenCalls: 0 },
    ])
  })
})

describe('quotaAlertStatus', () => {
  it('reaching the threshold exactly is not over it; one token more is', () => {
    expect(status([rec({ cachedInputTokens: 70 })])).toMatchObject({ tokens: 100, state: 'ok', calls: 1 })
    expect(status([rec({ outputTokens: 21 })])).toMatchObject({ tokens: 101, state: 'high' })
  })

  it('an hour with no calls is a true zero', () => {
    expect(status([])).toMatchObject({ tokens: 0, calls: 0, state: 'ok' })
  })

  it('missing data under the threshold is unknown; nothing measured gives null tokens', () => {
    const noCount = rec({ tokensUnknown: true, inputTokens: 0, outputTokens: 0 })
    expect(status([noCount])).toMatchObject({ tokens: null, unknownTokenCalls: 1, state: 'unknown' })
    expect(status([rec({ inputTokens: 1, outputTokens: 1 }), noCount])).toMatchObject({ tokens: 2, state: 'unknown' })
    expect(status([rec({ modelId: 'gone/model' })])).toMatchObject({ tokens: null, unclassifiedCalls: 1, state: 'unknown' })
  })

  it('a failed or timed-out call with no token count is unknown, never zero; blocked and budget refusals are a true zero', () => {
    const failed = rec({ outcome: 'error', inputTokens: 0, outputTokens: 0, errorMessage: 'upstream 529' })
    expect(status([failed])).toMatchObject({ calls: 1, tokens: null, unknownTokenCalls: 1, state: 'unknown' })
    expect(status([rec({ outcome: 'timeout', inputTokens: 0, outputTokens: 0 })])).toMatchObject({ unknownTokenCalls: 1, state: 'unknown' })
    expect(status([rec({ inputTokens: 10, outputTokens: 0 }), failed])).toMatchObject({ tokens: 10, unknownTokenCalls: 1, state: 'unknown' })
    // An error after the provider reported its usage is measured.
    expect(status([rec({ outcome: 'error', inputTokens: 30, outputTokens: 0 })])).toMatchObject({ tokens: 30, unknownTokenCalls: 0, state: 'ok' })
    expect(status([rec({ outcome: 'blocked', inputTokens: 0, outputTokens: 0 }), rec({ outcome: 'budget_exceeded', inputTokens: 0, outputTokens: 0 })]))
      .toMatchObject({ tokens: 0, unknownTokenCalls: 0, state: 'ok' })
    // Over the threshold the measured sum is already a minimum.
    expect(status([rec({ inputTokens: 200 }), failed])).toMatchObject({ state: 'high', unknownTokenCalls: 1 })
  })

  it('measured over the threshold is high even with missing data', () => {
    expect(status([rec({ inputTokens: 200 }), rec({ tokensUnknown: true, inputTokens: 0, outputTokens: 0 })])).toMatchObject({ state: 'high', unknownTokenCalls: 1 })
  })

  it('looks only at its router and its UTC hour, and is off when disabled', () => {
    const others = [rec({ routerId: 'r2', inputTokens: 500 }), rec({ timestamp: '2026-03-01T09:59:59.999Z', inputTokens: 500 }), rec({ timestamp: '2026-03-01T11:00:00.000Z', inputTokens: 500 })]
    expect(status(others)).toMatchObject({ tokens: 0, state: 'ok' })
    expect(status([rec({ inputTokens: 500 })], alerted(100, false))).toMatchObject({ enabled: false, state: 'off', tokens: 520 })
  })

  it('only routers of kind router carry an alert', () => {
    const alert = { quotaConsumptionAlert: { tokensPerHour: 1 } }
    expect(routersWithAlert([router('a', alert), router('b'), router('c', { kind: 'orchestrator', ...alert })]).map(r => r.id)).toEqual(['a'])
  })
})

describe('quotaConsumption', () => {
  const input = {
    ...config,
    routers: [alerted(100), router('r2', { quotaConsumptionAlert: { tokensPerHour: 5 } })],
    records: [rec({ tokenId: 't1', inputTokens: 200 }), rec({ tokenId: 't2' }), rec({ routerId: 'r2' }), rec({ modelId: 'gone/model', tokenId: 't1' })],
    visibleRouter: () => true,
    window: { since: new Date(0), until: new Date('2026-03-02T00:00:00.000Z') },
    tokenIds: null,
    now: new Date('2026-03-01T10:30:00.000Z'),
  }

  it('a token filter narrows rows and totals, never the state of an alert', () => {
    const out = quotaConsumption({ ...input, tokenIds: new Set(['t2']) })
    expect(out.rows).toHaveLength(1)
    expect(out.totals).toMatchObject({ calls: 1, inputTokens: 80 })
    expect(out.unclassifiedCalls).toBe(0)
    expect(out.alerts.find(a => a.routerId === 'r1')).toMatchObject({ tokens: 320, state: 'high', unclassifiedCalls: 1 })
    expect(out.alerts.find(a => a.routerId === 'r2')).toMatchObject({ enabled: false, state: 'off' })
  })

  it('a router the caller cannot see appears nowhere', () => {
    const out = quotaConsumption({ ...input, visibleRouter: id => id === 'r2' })
    expect(out.rows.map(r => r.routerId)).toEqual(['r2'])
    expect(out.alerts.map(a => a.routerId)).toEqual(['r2'])
    expect(out.unclassifiedCalls).toBe(0)
  })
})
