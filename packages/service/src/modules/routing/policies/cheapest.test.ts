import { describe, it, expect } from 'vitest'
import { cheapestPolicy } from './cheapest.js'
import type { PolicyInput } from './types.js'
import type { ModelConfig } from '@routerly/shared'

function makeModel(id: string, inputPerMillion: number, outputPerMillion: number): ModelConfig {
  return {
    id,
    name: id,
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion, outputPerMillion },
  }
}

function makeInput(candidates: PolicyInput['candidates']): PolicyInput {
  return { request: { model: 'auto', messages: [] }, candidates } as PolicyInput
}

describe('cheapestPolicy', () => {
  it('assigns 1.0 to the cheapest model', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('cheap', 1, 2) },
      { model: makeModel('expensive', 10, 20) },
    ]))
    expect(result.routing.find(r => r.model === 'cheap')!.point).toBe(1.0)
  })

  it('assigns proportional score to more expensive models', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('cheap', 2, 2) },   // avgCost = 2
      { model: makeModel('expensive', 4, 4) }, // avgCost = 4 → 2/4 = 0.5
    ]))
    const expensiveScore = result.routing.find(r => r.model === 'expensive')!.point
    expect(expensiveScore).toBeCloseTo(0.5, 5)
  })

  it('free model (cost=0) always gets 1.0', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('free', 0, 0) },
      { model: makeModel('paid', 2, 2) },
    ]))
    expect(result.routing.find(r => r.model === 'free')!.point).toBe(1.0)
  })

  it('paid models get at most 0.5 when a free model is present', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('free', 0, 0) },
      { model: makeModel('cheap-paid', 1, 1) },
      { model: makeModel('pricier', 2, 2) },
    ]))
    const cheapPaidScore = result.routing.find(r => r.model === 'cheap-paid')!.point
    const pricierScore = result.routing.find(r => r.model === 'pricier')!.point
    expect(cheapPaidScore).toBeLessThanOrEqual(0.5)
    expect(pricierScore).toBeLessThan(cheapPaidScore)
  })

  it('handles single candidate', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('solo', 5, 10) },
    ]))
    expect(result.routing).toHaveLength(1)
    expect(result.routing[0]!.point).toBe(1.0)
  })

  it('includes avgCostPerMillion in output', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('m', 4, 8) },
    ]))
    expect(result.routing[0]!.avgCostPerMillion).toBe(6)
  })

  it('all free models all get 1.0', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('a', 0, 0) },
      { model: makeModel('b', 0, 0) },
    ]))
    expect(result.routing[0]!.point).toBe(1.0)
    expect(result.routing[1]!.point).toBe(1.0)
  })

  it('10x more expensive model gets ~0.1 score', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('cheap', 1, 1) },
      { model: makeModel('pricey', 10, 10) },
    ]))
    const priceyScore = result.routing.find(r => r.model === 'pricey')!.point
    expect(priceyScore).toBeCloseTo(0.1, 5)
  })

  it('price not configured (missing/NaN/negative/half) is unknown, not free: neutral 0.5, flagged (ROUT-510)', async () => {
    const noCost = { ...makeModel('nocost', 0, 0), cost: undefined } as unknown as ModelConfig
    const noOutput = { ...makeModel('noout', 1, 1), cost: { inputPerMillion: 1 } } as unknown as ModelConfig
    const result = await cheapestPolicy(makeInput([
      { model: noCost }, { model: noOutput }, { model: makeModel('nan', NaN, NaN) },
      { model: makeModel('neg', -1, -1) }, { model: makeModel('paid', 2, 2) },
    ]))
    const e = (id: string) => result.routing.find(r => r.model === id)!
    for (const id of ['nocost', 'noout', 'nan', 'neg']) {
      expect(e(id).point).toBe(0.5)
      expect(e(id).priceUnknown).toBe(true)
    }
    expect(e('paid').point).toBe(1.0)          // unknown models do not count as free: no 0.5 ceiling
    expect(e('paid').priceUnknown).toBeUndefined()
  })

  it('declared 0 stays free next to an unknown price (ROUT-510)', async () => {
    const unknown = { ...makeModel('unknown', 0, 0), cost: {} } as unknown as ModelConfig
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('ollama', 0, 0) }, { model: unknown }, { model: makeModel('paid', 2, 2) },
    ]))
    const pt = (id: string) => result.routing.find(r => r.model === id)!.point
    expect(pt('ollama')).toBe(1.0)
    expect(pt('unknown')).toBe(0.5)
    expect(pt('paid')).toBe(0.5)
  })

  it('only unknown prices: all neutral, no division by zero', async () => {
    const result = await cheapestPolicy(makeInput([
      { model: makeModel('a', NaN, 1) }, { model: makeModel('b', 1, NaN) },
    ]))
    expect(result.routing.map(r => r.point)).toEqual([0.5, 0.5])
  })
})

describe('cheapestPolicy with time-of-day windows and tiers (ROUT-1323)', () => {
  // DeepSeek-like: full price avg 2.64, off-peak window (16:30-00:30 UTC) at half price, avg 1.32.
  const deepseek: ModelConfig = {
    ...makeModel('deepseek-v4-pro', 1.76, 3.52),
    cost: {
      inputPerMillion: 1.76, outputPerMillion: 3.52,
      pricingSchedule: [{ label: 'off-peak', from: '16:30', to: '00:30', timezone: 'UTC', inputPerMillion: 0.88, outputPerMillion: 1.76 }],
    },
  } as ModelConfig
  // Haiku-like: avg 1.0, above 100k input tokens avg 1.5.
  const haiku: ModelConfig = {
    ...makeModel('claude-haiku-5-5', 0.5, 1.5),
    cost: { inputPerMillion: 0.5, outputPerMillion: 1.5, pricingTiers: [{ metric: 'context_tokens', above: 100_000, inputPerMillion: 1, outputPerMillion: 2 }] },
  } as ModelConfig
  const offPeak = new Date('2026-12-09T18:00:00Z')
  const peak = new Date('2026-12-09T10:00:00Z')
  const long = { model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(600_000) }] } // ~150k tokens
  const short = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }
  const rank = async (request: object, at: Date) => {
    const out = await cheapestPolicy({ request, candidates: [{ model: haiku }, { model: deepseek }], at } as PolicyInput)
    return { order: [...out.routing].sort((a, b) => b.point - a.point).map(r => r.model), out }
  }

  it('short request: the cheaper base model leads in every window', async () => {
    expect((await rank(short, offPeak)).order[0]).toBe('claude-haiku-5-5')
    expect((await rank(short, peak)).order[0]).toBe('claude-haiku-5-5')
  })

  it('long request: off-peak DeepSeek leads Haiku above its tier, at full price it falls behind', async () => {
    const off = await rank(long, offPeak)
    expect(off.order).toEqual(['deepseek-v4-pro', 'claude-haiku-5-5'])
    const ds = off.out.routing.find(r => r.model === 'deepseek-v4-pro')!
    expect(ds.detail).toEqual({ pricePerMillion: 1.32, priceWindow: 'off-peak' })
    expect(off.out.routing.find(r => r.model === 'claude-haiku-5-5')!.detail).toEqual({ pricePerMillion: 1.5 })
    const full = await rank(long, peak)
    expect(full.order).toEqual(['claude-haiku-5-5', 'deepseek-v4-pro'])
    expect(full.out.routing.find(r => r.model === 'deepseek-v4-pro')!.detail).toEqual({ pricePerMillion: 2.64 })
  })
})
