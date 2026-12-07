import { describe, it, expect, vi } from 'vitest'
import { averagePricePerMillion, calculateCost, ratesFor } from './cost.js'
import type { ModelConfig, PricingTier } from '@routerly/shared'

function model(overrides: Partial<ModelConfig['cost']> = {}): ModelConfig {
  return {
    id: 'test-model',
    name: 'Test',
    provider: 'openai',
    endpoint: 'http://localhost',
    cost: {
      inputPerMillion: 1.0,
      outputPerMillion: 2.0,
      ...overrides,
    },
  } as ModelConfig
}

describe('calculateCost', () => {
  it('basic input + output cost', () => {
    const cost = calculateCost(1_000_000, 1_000_000, model())
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('zero tokens → zero cost', () => {
    expect(calculateCost(0, 0, model())).toBe(0)
  })

  it('cached input uses cachePerMillion when set', () => {
    const m = model({ cachePerMillion: 0.1 })
    // 1M cached tokens at 0.1/M + 1M output at 2/M = 2.1
    const cost = calculateCost(1_000_000, 1_000_000, m, 1_000_000)
    expect(cost).toBeCloseTo(2.1, 9)
  })

  it('cached input falls back to inputPerMillion when cachePerMillion absent', () => {
    // 1M cached → inputPerMillion(1.0) + 1M output → 2.0 = 3.0
    const cost = calculateCost(1_000_000, 1_000_000, model(), 1_000_000)
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('warns once per model when cache reads have no cachePerMillion', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const m = { ...model(), id: 'warn-once-model' } as ModelConfig
    calculateCost(1000, 0, m, 500)
    calculateCost(1000, 0, m, 500)
    expect(warn).toHaveBeenCalledTimes(1)
    calculateCost(1000, 0, { ...model({ cachePerMillion: 0.1 }), id: 'priced-model' } as ModelConfig, 500)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('cache write uses cacheWritePerMillion when set', () => {
    const m = model({ cacheWritePerMillion: 0.5 })
    // 1M write at 0.5 + 1M output at 2.0 = 2.5
    const cost = calculateCost(1_000_000, 1_000_000, m, 0, 1_000_000)
    expect(cost).toBeCloseTo(2.5, 9)
  })

  it('cache write falls back to inputPerMillion when cacheWritePerMillion absent', () => {
    // 1M write at 1.0 + 1M output at 2.0 = 3.0
    const cost = calculateCost(1_000_000, 1_000_000, model(), 0, 1_000_000)
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('cached + write tokens are subtracted from plain input', () => {
    // 2M inputTokens, 500k cached, 500k write → 1M plain at 1.0 = 1.0
    // + 500k cached at 1.0 = 0.5
    // + 500k write at 1.0  = 0.5
    // + 0 output            = 0
    const cost = calculateCost(2_000_000, 0, model(), 500_000, 500_000)
    expect(cost).toBeCloseTo(2.0, 9)
  })

  it('small token count rounds correctly', () => {
    // 1 input token at $1/M + 1 output at $2/M = 0.000003
    const cost = calculateCost(1, 1, model())
    expect(cost).toBeCloseTo(0.000003, 9)
  })
})

describe('calculateCost without a tracked price (ROUT-547)', () => {
  it('returns null for a model with no cost, 0 for a free one', async () => {
    const { calculateCost } = await import('./cost.js')
    const base = { id: 'a', name: 'a', provider: 'omniroute', endpoint: 'http://x', contextWindow: 0 } as never
    expect(calculateCost(1000, 1000, base)).toBeNull()
    expect(calculateCost(1000, 1000, { ...(base as object), cost: { inputPerMillion: 0, outputPerMillion: 0 } } as never)).toBe(0)
  })
})

describe('ratesFor pricing tiers (ROUT-974)', () => {
  const tier = (above: number, inputPerMillion: number, outputPerMillion: number, extra: Partial<PricingTier> = {}): PricingTier =>
    ({ metric: 'context_tokens', above, inputPerMillion, outputPerMillion, ...extra })

  it('base price up to "above" included, the tier above it', () => {
    const price = { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(500_000, 3, 6)] }
    expect(ratesFor(price, 500_000)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(ratesFor(price, 500_001)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
  })

  it('picks the highest "above" exceeded, whatever the list order', () => {
    const price = { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(2_000_000, 5, 10), tier(500_000, 3, 6)] }
    expect(ratesFor(price, 600_000)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
    expect(ratesFor(price, 3_000_000)).toMatchObject({ inputPerMillion: 5, outputPerMillion: 10 })
    expect(ratesFor(price, 2_000_000)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
  })

  it('cache: a tier uses its own cache rate, or the tier input when it has none, never the base cache rates', () => {
    const withCache = { inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.25, pricingTiers: [tier(100, 3, 6, { cachePerMillion: 0.3 })] }
    expect(ratesFor(withCache, 200)).toEqual({ inputPerMillion: 3, outputPerMillion: 6, cachePerMillion: 0.3 })
    const noCache = { inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.25, pricingTiers: [tier(100, 3, 6)] }
    const rates = ratesFor(noCache, 200)
    expect(rates.cachePerMillion).toBeUndefined()
    expect(rates.cacheWritePerMillion).toBeUndefined()
    // 200 input, 100 cached (read at tier input 3), 100 written (at tier input 3), 0 output
    expect(calculateCost(200, 0, { id: 'tier-cache', cost: noCache } as ModelConfig, 100, 100)).toBeCloseTo(200 / 1_000_000 * 3, 9)
  })

  it('a tier-priced call bills the tier rates in calculateCost', () => {
    const m = { id: 'tier-cost', cost: { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(500_000, 3, 6)] } } as ModelConfig
    // 1M input at 3/M + 1M output at 6/M = 9; the base would give 3
    expect(calculateCost(1_000_000, 1_000_000, m)).toBeCloseTo(9, 9)
    expect(calculateCost(400_000, 1_000_000, m)).toBeCloseTo(0.4 + 2 + 0, 9)
  })

  it('ignores tiers of another metric or with non-finite prices, and an empty list', () => {
    const base = { inputPerMillion: 1, outputPerMillion: 2 }
    expect(ratesFor({ ...base, pricingTiers: [{ ...tier(10, 9, 9), metric: 'cost' }] }, 1_000)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [tier(10, Number.NaN, 9)] }, 1_000)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [tier(10, 9, 9, { cachePerMillion: Number.NaN })] }, 1_000)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [] }, 1_000_000)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(ratesFor(base, 1_000_000)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
  })
})

describe('averagePricePerMillion (ROUT-1067)', () => {
  it('averages input and output; 0 is free', () => {
    expect(averagePricePerMillion({ inputPerMillion: 3, outputPerMillion: 15 })).toBe(9)
    expect(averagePricePerMillion({ inputPerMillion: 0, outputPerMillion: 0 })).toBe(0)
  })

  it.each([undefined, {}, { inputPerMillion: 1 }, { inputPerMillion: Number.NaN, outputPerMillion: 1 }, { inputPerMillion: -1, outputPerMillion: 1 }])('is unknown, never 0, for %o', (cost) => {
    expect(averagePricePerMillion(cost)).toBeNull()
  })
})
