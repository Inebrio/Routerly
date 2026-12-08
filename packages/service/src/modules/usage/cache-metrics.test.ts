import { describe, it, expect } from 'vitest'
import type { ModelInstance, ProviderConnection, RouterConfig, UsageRecord } from '@routerly/shared'
import { cacheQuotaSummary, type CacheQuotaInput } from './cache-metrics.js'

const WEIGHTS = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }
const conn = (over: Record<string, unknown> = {}) => ({ id: 'c-sub', providerId: 'anthropic-oauth', enabled: true, quota: { weights: WEIGHTS }, ...over }) as unknown as ProviderConnection
const baseConnections = [conn(), conn({ id: 'c-pay', providerId: 'openai', quota: undefined }), conn({ id: 'c-bare', quota: undefined })]
const instances = [
  { id: 'sub/m1', connectionId: 'c-sub' },
  { id: 'sub/m2', connectionId: 'c-sub' },
  { id: 'pay/gpt', connectionId: 'c-pay' },
  { id: 'bare/m', connectionId: 'c-bare' },
  { id: 'orphan/x', connectionId: 'c-gone' },
] as unknown as ModelInstance[]
const routers = [{ id: 'support' }, { id: 'research' }, { id: 'pt', kind: 'passthrough' }] as unknown as RouterConfig[]

let n = 0
const rec = (over: Record<string, unknown> = {}) => ({
  id: `u${String(n++).padStart(3, '0')}`, timestamp: '2026-12-07T10:15:00.000Z', routerId: 'support', modelId: 'sub/m1', modelResolved: true,
  inputTokens: 0, outputTokens: 0, cost: 0, latencyMs: 1, outcome: 'success', ...over,
}) as UsageRecord

const input = (records: UsageRecord[], over: Partial<CacheQuotaInput> = {}): CacheQuotaInput => ({
  instances, connections: baseConnections, routers, records, context: records, lastHour: [], allInWindow: null, ...over,
})

// The call of the plan: 100 uncached + 600 read + 300 written, 10 out = 100 + 60 + 375 + 50 = 585 quota tokens.
const cached = (over: Record<string, unknown> = {}) => rec({ inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300, outputTokens: 10, ...over })

describe('cacheQuotaSummary: cache measures (ROUT-1259)', () => {
  it('hit rate = reads / input over the answered client calls with cache data', () => {
    const s = cacheQuotaSummary(input([
      cached(),
      rec({ modelId: 'pay/gpt', inputTokens: 1000, cachedInputTokens: 0, outputTokens: 5 }),
      rec({ inputTokens: 500, outputTokens: 5 }),
      // Not client calls or not answered: outside the measure.
      cached({ callType: 'routing' }),
      cached({ outcome: 'error' }),
    ]))
    expect(s.total.hitRate).toBe(0.3)
    expect(s.total.callsWithoutCacheData).toBe(1)
    expect(s.byModel['sub/m1']!.hitRate).toBe(0.6)
    expect(s.byModel['pay/gpt']!.hitRate).toBe(0)
  })

  it('cache writes per message: writes / requests whose provider reported writes', () => {
    const s = cacheQuotaSummary(input([
      cached({ traceId: 't1', cacheCreationInputTokens: 300 }),
      cached({ traceId: 't1', cacheCreationInputTokens: 100 }),
      rec({ traceId: 't2', inputTokens: 50 }),
      cached({ traceId: undefined }),
    ]))
    expect(s.total.requests).toBe(2)
    expect(s.total.requestsWithoutTrace).toBe(1)
    expect(s.total.cacheWriteTokensPerMessage).toBe(400)
    expect(s.total.requestsWithCacheWrites).toBe(1)
  })

  it('model switches per task, read on the context even when the records are narrowed to one model', () => {
    const at = (m: number) => `2026-12-07T10:0${m}:00.000Z`
    const context = [
      rec({ taskId: 'A', modelId: 'sub/m1', timestamp: at(1) }),
      rec({ taskId: 'A', modelId: 'sub/m2', timestamp: at(2) }),
      rec({ taskId: 'A', modelId: 'sub/m1', timestamp: at(3) }),
      rec({ taskId: 'A', modelId: 'sub/m1', timestamp: at(4), outcome: 'error' }),
      rec({ taskId: 'B', modelId: 'sub/m1', timestamp: at(1) }),
      rec({ taskId: undefined }),
    ]
    const s = cacheQuotaSummary(input(context))
    expect(s.total.tasks).toBe(2)
    expect(s.total.callsWithoutTask).toBe(1)
    expect(s.total.modelSwitchesPerTask).toBe(1)
    expect(s.byModel['sub/m2']!.modelSwitchesPerTask).toBe(1)
    expect(s.byModel['sub/m1']!.modelSwitchesPerTask).toBe(0.5)

    const narrowed = cacheQuotaSummary(input(context.filter(r => r.modelId === 'sub/m1'), { context }))
    expect(narrowed.total.modelSwitchesPerTask).toBe(1)
    expect(cacheQuotaSummary(input([rec()])).total.modelSwitchesPerTask).toBeNull()
  })

  it('routing calls per request, joined on the traceId, from the context', () => {
    const routing = (traceId?: string) => rec({ callType: 'routing', modelId: 'pay/gpt', traceId })
    const records = [rec({ traceId: 't1', modelId: 'sub/m1' }), rec({ traceId: 't2', modelId: 'sub/m2' })]
    const context = [...records, routing('t1'), routing('t1'), routing('t2'), routing(undefined)]
    // A model filter drops the routing records from `records`: they are still read on the context.
    const s = cacheQuotaSummary(input(records, { context }))
    expect(s.total.routingCallsPerRequest).toBe(1.5)
    expect(s.total.routingCallsWithoutTrace).toBe(1)
    expect(s.byRouter['support']!.routingCallsPerRequest).toBe(1.5)
    expect(s.byModel['sub/m1']!.routingCallsPerRequest).toBe(2)
    expect(s.byModel['sub/m2']!.routingCallsPerRequest).toBe(1)
    expect(s.byModel['sub/m1']!.routingCallsWithoutTrace).toBe(0)
  })
})

describe('cacheQuotaSummary: quota tokens (ROUT-1259)', () => {
  it('weighs every component; a call without cache data weighs input and output; pay-per-use stays out', () => {
    const s = cacheQuotaSummary(input([
      cached(),
      rec({ inputTokens: 200, outputTokens: 10 }),
      rec({ modelId: 'pay/gpt', inputTokens: 5000, outputTokens: 500 }),
    ]))
    expect(s.total.quotaTokens).toBe(835)
    expect(s.total.quotaCalls).toBe(2)
    expect(s.byModel['pay/gpt']!.quotaTokens).toBeNull()
    expect(s.byModel['pay/gpt']!.quotaCalls).toBe(0)
  })

  it('reads the current weights on the history: changed, removed (price ratio) or unknown', () => {
    const records = [cached()]
    const withOutput2 = [conn({ quota: { weights: { ...WEIGHTS, output: 2 } } }), ...baseConnections.slice(1)]
    expect(cacheQuotaSummary(input(records, { connections: withOutput2 })).total.quotaTokens).toBe(555)

    // Weights removed: the model price ratio (3 / 15 / 0.3 / 3.75 per million) gives the same 1 / 5 / 0.1 / 1.25.
    const priced = instances.map(i => i.id === 'sub/m1' ? { ...i, cost: { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 } } : i) as ModelInstance[]
    const unset = [conn({ quota: undefined }), ...baseConnections.slice(1)]
    expect(cacheQuotaSummary(input(records, { connections: unset, instances: priced })).total.quotaTokens).toBe(585)

    // No weight and no price: unknown, counted, never 0.
    const s = cacheQuotaSummary(input([cached({ modelId: 'bare/m' })]))
    expect(s.total.quotaTokens).toBeNull()
    expect(s.total.unweightedCalls).toBe(1)
    expect(s.total.quotaCalls).toBe(1)
  })

  it('a component without a weight only matters when it carries tokens; weight 0 is valid', () => {
    const noWrite = [conn({ quota: { weights: { input: 1, output: 5, cacheRead: 0.1 } } }), ...baseConnections.slice(1)]
    expect(cacheQuotaSummary(input([cached({ cacheCreationInputTokens: 0 })], { connections: noWrite })).total.quotaTokens).toBe(400 + 60 + 50)
    const s = cacheQuotaSummary(input([cached()], { connections: noWrite }))
    expect(s.total.quotaTokens).toBeNull()
    expect(s.total.unweightedCalls).toBe(1)
    const zero = [conn({ quota: { weights: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }), ...baseConnections.slice(1)]
    expect(cacheQuotaSummary(input([cached()], { connections: zero })).total.quotaTokens).toBe(0)
  })

  it('last hour, peak hour (earliest on a tie) and share of the connection', () => {
    const support = cached({ timestamp: '2026-12-07T09:10:00.000Z' })
    const research = rec({ routerId: 'research', modelId: 'sub/m2', inputTokens: 15, outputTokens: 80, timestamp: '2026-12-07T10:10:00.000Z' })
    const s = cacheQuotaSummary(input([support, research], { lastHour: [research], allInWindow: [support, research] }))
    expect(s.total.quotaTokens).toBe(1000)
    expect(s.total.quotaTokensLastHour).toBe(415)
    expect(s.total.quotaTokensPeakHour).toEqual({ hour: '2026-12-07T09:00:00.000Z', tokens: 585 })
    expect(s.byRouter['support']!.quotaTokensLastHour).toBeNull()
    expect(s.byRouter['support']!.quotaShare).toBe(0.585)
    expect(s.byRouter['research']!.quotaShare).toBe(0.415)
    expect(s.byModel['sub/m1']!.quotaShare).toBe(0.585)
    expect(s.total.quotaShare).toBeNull()

    const tie = cacheQuotaSummary(input([cached({ timestamp: '2026-12-07T11:00:00.000Z' }), cached({ timestamp: '2026-12-07T09:59:00.000Z' })]))
    expect(tie.total.quotaTokensPeakHour).toEqual({ hour: '2026-12-07T09:00:00.000Z', tokens: 585 })

    // A caller that does not see every router gets no share.
    const scoped = cacheQuotaSummary(input([support, research], { allInWindow: null }))
    expect(scoped.byRouter['support']!.quotaShare).toBeNull()
  })

  it('a period with only older records: period and peak hour from them, last hour null, never 0', () => {
    const old = cached({ timestamp: '2026-12-07T06:40:00.000Z' })
    const s = cacheQuotaSummary(input([old], { lastHour: [], allInWindow: [old] }))
    expect(s.total.quotaTokens).toBe(585)
    expect(s.total.quotaTokensPeakHour).toEqual({ hour: '2026-12-07T06:00:00.000Z', tokens: 585 })
    expect(s.total.quotaTokensLastHour).toBeNull()
    expect(s.byRouter['support']!.quotaTokensLastHour).toBeNull()
    expect(s.byModel['sub/m1']!.quotaShare).toBe(1)
  })

  it('unknown tokens, deleted model or connection, passthrough traffic: excluded and counted', () => {
    const s = cacheQuotaSummary(input([
      rec({ outcome: 'error', inputTokens: 0, outputTokens: 0 }),
      rec({ modelId: 'gone/model' }),
      rec({ modelId: 'orphan/x' }),
      rec({ routerId: 'pt', modelId: 'whatever', modelResolved: undefined }),
    ]))
    expect(s.total.unknownTokenCalls).toBe(1)
    expect(s.total.unclassifiedCalls).toBe(2)
    expect(s.total.quotaCalls).toBe(1)
    expect(s.total.quotaTokens).toBeNull()
    expect(s.total.quotaTokensPeakHour).toBeNull()
    expect(s.byModel['gone/model']!.unclassifiedCalls).toBe(1)
  })

  it('an empty period gives null measures and zero counters, never NaN', () => {
    const s = cacheQuotaSummary(input([], { allInWindow: [] }))
    expect(s).toEqual({
      total: {
        hitRate: null, callsWithoutCacheData: 0, requests: 0, requestsWithoutTrace: 0, cacheWriteTokensPerMessage: null, requestsWithCacheWrites: 0,
        tasks: 0, callsWithoutTask: 0, modelSwitchesPerTask: null, routingCallsPerRequest: null, routingCallsWithoutTrace: 0,
        quotaCalls: 0, quotaTokens: null, quotaTokensLastHour: null, quotaTokensPeakHour: null, quotaShare: null,
        unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0,
      },
      byRouter: {},
      byModel: {},
    })
    expect(JSON.stringify(cacheQuotaSummary(input([rec()])))).not.toMatch(/NaN|Infinity/)
  })
})
