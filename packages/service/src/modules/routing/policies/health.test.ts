import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(),
}))

import { healthPolicy } from './health.js'
import { readConfig } from '../../config/loader.js'
import type { PolicyInput } from './types.js'
import type { ModelConfig, UsageRecord } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)

afterEach(() => { vi.clearAllMocks() })

function makeModel(id: string): ModelConfig {
  return {
    id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 1, outputPerMillion: 3 },
  }
}

function makeRecord(modelId: string, minutesAgo: number, outcome: 'success' | 'error' | 'timeout' | 'blocked'): UsageRecord {
  return {
    id: `r-${modelId}-${minutesAgo}-${outcome}`,
    timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    routerId: 'p1', modelId,
    inputTokens: 100, outputTokens: 50, cost: 0.01,
    latencyMs: 300, outcome, callType: 'completion',
    costInput: 0.005, costOutput: 0.005, priceInput: 1, priceOutput: 3,
  } as UsageRecord
}

function makeInput(candidates: PolicyInput['candidates'], config?: any): PolicyInput {
  return { request: { model: 'auto', messages: [] }, candidates, config } as PolicyInput
}

describe('healthPolicy', () => {
  it('returns 1.0 for all models with no recent records', async () => {
    mockReadConfig.mockResolvedValue([])
    const result = await healthPolicy(makeInput([
      { model: makeModel('a') },
      { model: makeModel('b') },
    ]))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[1]!.point).toBe(1.0)
    expect(result.demotes).toBeUndefined()
  })

  it('returns 1.0 for model with only successful records', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 5, 'success'),
      makeRecord('a', 10, 'success'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBe(1.0)
  })

  it('reduces score for models with recent errors', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 2, 'error'),
      makeRecord('a', 3, 'success'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBeLessThan(1.0)
    expect(result.routing[0]!.point).toBeGreaterThan(0)
  })

  it('a moderation refusal is not a model fault: the refusing model stays a candidate (ROUT-630)', async () => {
    mockReadConfig.mockResolvedValue([
      { ...makeRecord('a', 1, 'error'), moderationRefusal: true },
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.demotes).toBeUndefined()

    // Control: the same record without the marker trips the breaker.
    mockReadConfig.mockResolvedValue([makeRecord('a', 1, 'error')])
    const tripped = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(tripped.demotes).toEqual(['a'])
  })

  it('trips circuit breaker when error rate >= threshold', async () => {
    // Many recent errors → circuit breaker fires
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 1, 'error'),
      makeRecord('a', 2, 'error'),
      makeRecord('a', 3, 'error'),
      makeRecord('a', 4, 'error'),
      makeRecord('a', 5, 'error'),
      makeRecord('a', 6, 'error'),
      makeRecord('a', 7, 'error'),
      makeRecord('a', 8, 'error'),
      makeRecord('a', 9, 'error'),
      makeRecord('a', 10, 'success'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }], { circuitBreaker: 0.5 }))
    expect(result.routing[0]!.point).toBe(0.0)
    expect(result.demotes).toContain('a')
  })

  it('both demoted: over-rate only ranks ahead of a model still in cooldown', async () => {
    mockReadConfig.mockResolvedValue([
      // a: breaker over the rate, last 3 are successes -> no cooldown
      ...[20, 19, 18, 17, 16, 15, 14, 13].map(m => makeRecord('a', m, 'error')),
      makeRecord('a', 3, 'success'), makeRecord('a', 2, 'success'), makeRecord('a', 1, 'success'),
      // b: 3 consecutive recent errors -> cooldown
      makeRecord('b', 3, 'error'), makeRecord('b', 2, 'error'), makeRecord('b', 1, 'error'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }, { model: makeModel('b') }], { circuitBreaker: 0.2 }))
    const [a, b] = result.routing
    expect(result.demotes).toEqual(expect.arrayContaining(['a', 'b']))
    expect(b!.point).toBe(0)
    expect(a!.point).toBeGreaterThan(0)
  })

  it('counts timeout as error for health', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 1, 'timeout'),
      makeRecord('a', 2, 'timeout'),
      makeRecord('a', 3, 'timeout'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }], { circuitBreaker: 0.5 }))
    expect(result.routing[0]!.point).toBe(0.0)
  })

  it('ignores records outside the time window', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 30, 'error'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }], { windowMinutes: 10 }))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[0]!.recentCalls).toBe(0)
  })

  it('includes recentCalls and weightedErrorRate in output', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 5, 'success'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(result.routing[0]!.recentCalls).toBe(1)
    expect(result.routing[0]!.weightedErrorRate).toBe(0)
  })

  it('does not add demotes when no circuit breaker trips', async () => {
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 5, 'success'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    expect(result.demotes).toBeUndefined()
  })

  it('does not count guardrail-blocked records from the health window (#77)', async () => {
    // A blocked record never ran the model — it must not enter the window, so it
    // neither counts as a call nor dilutes the error-rate denominator.
    mockReadConfig.mockResolvedValue([
      makeRecord('a', 1, 'error'),
      makeRecord('a', 2, 'blocked'),
      makeRecord('a', 3, 'blocked'),
    ])
    const result = await healthPolicy(makeInput([{ model: makeModel('a') }]))
    // Only the error is in the window — recentCalls is 1, not 3.
    expect(result.routing[0]!.recentCalls).toBe(1)
    // With the single (error) record in-window, weighted error rate is 1.
    expect(result.routing[0]!.weightedErrorRate).toBe(1)
  })

  describe('consecutive errors + cooldown', () => {
    const run = async (recs: UsageRecord[], cfg?: any) => {
      mockReadConfig.mockResolvedValue(recs)
      return healthPolicy(makeInput([{ model: makeModel('a') }], cfg))
    }
    const ok = (m: number) => makeRecord('a', m, 'success')
    const ko = (m: number) => makeRecord('a', m, 'error')

    it('demotes after 3 consecutive errors inside cooldown', async () => {
      const r = await run([ok(10), ko(0.5), ko(0.4), ko(0.3)], { circuitBreaker: 1.1 })
      expect(r.demotes).toEqual(['a'])
    })
    it('timeout counts as error', async () => {
      const r = await run([ok(10), ko(0.5), ko(0.4), makeRecord('a', 0.3, 'timeout')], { circuitBreaker: 1.1 })
      expect(r.demotes).toEqual(['a'])
    })
    it('cooldown expired → probe allowed', async () => {
      const r = await run([ok(10), ko(5), ko(4), ko(3)], { circuitBreaker: 1.1 })
      expect(r.demotes).toBeUndefined()
    })
    it('success in the series → not excluded', async () => {
      const r = await run([ko(0.5), ok(0.4), ko(0.3)], { circuitBreaker: 1.1 })
      expect(r.demotes).toBeUndefined()
    })
    it('blocked ignored', async () => {
      const r = await run([ko(0.5), ko(0.4), makeRecord('a', 0.35, 'blocked'), ko(0.3)], { circuitBreaker: 1.1 })
      expect(r.demotes).toEqual(['a'])
    })
    it('consecutiveErrors=0 disables', async () => {
      const r = await run([ok(10), ko(0.5), ko(0.4), ko(0.3)], { circuitBreaker: 1.1, consecutiveErrors: 0 })
      expect(r.demotes).toBeUndefined()
    })
  })
})

describe('healthPolicy dopo resilience reset', () => {
  it('ignora i record falliti precedenti al reset (modello riabilitato)', async () => {
    const { markHealthReset, _clearHealthReset } = await import('../../resilience/health-reset.js')
    const usage = await import('../../usage/usageStore.js')
    const spy = vi.spyOn(usage, 'readUsageRecords').mockResolvedValue(
      Array.from({ length: 8 }, (_, i) => makeRecord('m1', 2 + i * 0.1, 'timeout')),
    )
    const input = makeInput([{ model: makeModel('m1') }] as any)
    expect((await healthPolicy(input)).demotes).toEqual(['m1'])
    await new Promise(r => setTimeout(r, 5))
    markHealthReset()
    const out = await healthPolicy(input)
    expect(out.demotes).toBeUndefined()
    expect(out.routing[0]!.point).toBe(1)
    _clearHealthReset()
    spy.mockRestore()
  })
})

describe('healthPolicy: routing calls are not the model health (ROUT-1086, ROUT-711 AC2)', () => {
  it('a run of failed routing calls does not demote the model', async () => {
    const usage = await import('../../usage/usageStore.js')
    const routingFailures = Array.from({ length: 8 }, (_, i) => ({ ...makeRecord('m1', 1 + i * 0.1, 'error'), callType: 'routing' as const }))
    const spy = vi.spyOn(usage, 'readUsageRecords').mockResolvedValue(routingFailures)
    const out = await healthPolicy(makeInput([{ model: makeModel('m1') }] as any))
    expect(out.demotes).toBeUndefined()
    expect(out.routing[0]!.point).toBe(1)
    spy.mockRestore()
  })

  it('completion failures still demote, next to routing ones that are ignored', async () => {
    const usage = await import('../../usage/usageStore.js')
    const completionFailures = Array.from({ length: 8 }, (_, i) => makeRecord('m1', 1 + i * 0.1, 'error'))
    const routingOk = Array.from({ length: 8 }, (_, i) => ({ ...makeRecord('m1', 1 + i * 0.1, 'success'), callType: 'routing' as const }))
    const spy = vi.spyOn(usage, 'readUsageRecords').mockResolvedValue([...completionFailures, ...routingOk])
    const out = await healthPolicy(makeInput([{ model: makeModel('m1') }] as any))
    expect(out.demotes).toEqual(['m1'])
    spy.mockRestore()
  })
})

describe('healthPolicy — request class with tools (ROUT-1128)', () => {
  const TOOL_REQUEST = { model: 'auto', messages: [], tools: [{ type: 'function', function: { name: 'f' } }] }
  const withTools = (r: UsageRecord): UsageRecord => ({ ...r, withTools: true as const })
  const rejected = (r: UsageRecord): UsageRecord => ({ ...withTools(r), outcome: 'error', requestRejected: true as const })
  const input = (request: object, candidates: PolicyInput['candidates'], config?: any): PolicyInput =>
    ({ request, candidates, config }) as unknown as PolicyInput

  // Three tool requests rejected with 400, interleaved with successes without tools (the dilution case).
  const interleaved = (): UsageRecord[] => [
    rejected(makeRecord('a', 1, 'error')),
    makeRecord('a', 1.2, 'success'),
    rejected(makeRecord('a', 1.5, 'error')),
    makeRecord('a', 1.7, 'success'),
    rejected(makeRecord('a', 2, 'error')),
    makeRecord('a', 2.2, 'success'),
    makeRecord('a', 2.4, 'success'),
  ]

  it.each([
    ['with tools', TOOL_REQUEST],
    ['without tools', { model: 'auto', messages: [] }],
  ])('models with only recent 400s stay candidates for a request %s: never excluded (ROUT-1001)', async (_label, request) => {
    const ids = ['deepseek', 'terra', 'luna', 'sol']
    mockReadConfig.mockResolvedValue(ids.flatMap(id => [1, 2, 3].map(m => rejected(makeRecord(id, m, 'error')))))
    const result = await healthPolicy(input(request, ids.map(id => ({ model: makeModel(id) }))))
    expect(result.excludes).toBeUndefined()
    expect(result.routing.map(r => r.model).sort()).toEqual([...ids].sort())
  })

  it('a request with tools is demoted to 0 after consecutive tool failures, not diluted by plain successes', async () => {
    mockReadConfig.mockResolvedValue(interleaved())
    const result = await healthPolicy(input(TOOL_REQUEST, [{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBe(0)
    expect(result.demotes).toEqual(['a'])
    expect(result.routing[0]!.detail).toEqual({ requestClass: 'tools', classCalls: 3, classErrorRate: expect.any(Number) })
  })

  it('a request without tools is neither demoted nor penalised by requestRejected records', async () => {
    mockReadConfig.mockResolvedValue(interleaved())
    const result = await healthPolicy(input({ model: 'auto', messages: [] }, [{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.demotes).toBeUndefined()
    expect(result.routing[0]!.detail).toEqual({ requestClass: 'default', classCalls: 4, classErrorRate: 0 })
  })

  it('a plain error (500/timeout) penalises both classes, as before', async () => {
    mockReadConfig.mockResolvedValue([
      withTools(makeRecord('a', 1, 'timeout')),
      makeRecord('a', 1.5, 'error'),
      makeRecord('a', 2, 'success'),
    ])
    const tools = await healthPolicy(input(TOOL_REQUEST, [{ model: makeModel('a') }]))
    const plain = await healthPolicy(input({ model: 'auto', messages: [] }, [{ model: makeModel('a') }]))
    expect(tools.routing[0]!.point).toBeLessThan(1.0)
    expect(plain.routing[0]!.point).toBeLessThan(1.0)
  })

  it('without records carrying tools the tool request scores exactly like before', async () => {
    // Freeze the clock: both runs decay the scores against the same instant, so a loaded machine
    // cannot make them drift apart between the two calls.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-05T06:00:00Z'))
    try {
      const records = [makeRecord('a', 1, 'error'), makeRecord('a', 2, 'success')]
      mockReadConfig.mockResolvedValue(records)
      const tools = await healthPolicy(input(TOOL_REQUEST, [{ model: makeModel('a') }]))
      mockReadConfig.mockResolvedValue(records)
      const plain = await healthPolicy(input({ model: 'auto', messages: [] }, [{ model: makeModel('a') }]))
      expect(tools.routing[0]!.point).toBeCloseTo(plain.routing[0]!.point, 9)
      expect(tools.routing[0]!.detail).toEqual({ requestClass: 'tools', classCalls: 0, classErrorRate: 0 })
    } finally {
      now.mockRestore()
    }
  })

  it('successes without tools do not break a tool-class cooldown', async () => {
    // Three tool failures, with plain successes between them and after them: the tool series still
    // sees three consecutive errors, so the cooldown applies.
    mockReadConfig.mockResolvedValue([
      rejected(makeRecord('a', 1, 'error')),
      makeRecord('a', 1.2, 'success'),
      makeRecord('a', 1.4, 'success'),
      rejected(makeRecord('a', 2, 'error')),
      makeRecord('a', 2.2, 'success'),
      rejected(makeRecord('a', 2.6, 'error')),
    ])
    const result = await healthPolicy(input(TOOL_REQUEST, [{ model: makeModel('a') }]))
    expect(result.routing[0]!.point).toBe(0)
    expect(result.demotes).toEqual(['a'])
  })
})
