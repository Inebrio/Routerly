import { describe, it, expect, vi } from 'vitest'
import { averagePricePerMillion, calculateCost, ratesFor } from './cost.js'
import type { ModelConfig, PricingTier, PriceWindow, TokenCost } from '@routerly/shared'

const AT = new Date('2026-12-07T12:00:00Z')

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
    const cost = calculateCost(1_000_000, 1_000_000, model(), AT)
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('zero tokens → zero cost', () => {
    expect(calculateCost(0, 0, model(), AT)).toBe(0)
  })

  it('cached input uses cachePerMillion when set', () => {
    const m = model({ cachePerMillion: 0.1 })
    // 1M cached tokens at 0.1/M + 1M output at 2/M = 2.1
    const cost = calculateCost(1_000_000, 1_000_000, m, AT, 1_000_000)
    expect(cost).toBeCloseTo(2.1, 9)
  })

  it('cached input falls back to inputPerMillion when cachePerMillion absent', () => {
    // 1M cached → inputPerMillion(1.0) + 1M output → 2.0 = 3.0
    const cost = calculateCost(1_000_000, 1_000_000, model(), AT, 1_000_000)
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('warns once per model when cache reads have no cachePerMillion', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const m = { ...model(), id: 'warn-once-model' } as ModelConfig
    calculateCost(1000, 0, m, AT, 500)
    calculateCost(1000, 0, m, AT, 500)
    expect(warn).toHaveBeenCalledTimes(1)
    calculateCost(1000, 0, { ...model({ cachePerMillion: 0.1 }), id: 'priced-model' } as ModelConfig, AT, 500)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('cache write uses cacheWritePerMillion when set', () => {
    const m = model({ cacheWritePerMillion: 0.5 })
    // 1M write at 0.5 + 1M output at 2.0 = 2.5
    const cost = calculateCost(1_000_000, 1_000_000, m, AT, 0, 1_000_000)
    expect(cost).toBeCloseTo(2.5, 9)
  })

  it('cache write falls back to inputPerMillion when cacheWritePerMillion absent', () => {
    // 1M write at 1.0 + 1M output at 2.0 = 3.0
    const cost = calculateCost(1_000_000, 1_000_000, model(), AT, 0, 1_000_000)
    expect(cost).toBeCloseTo(3.0, 9)
  })

  it('cached + write tokens are subtracted from plain input', () => {
    // 2M inputTokens, 500k cached, 500k write → 1M plain at 1.0 = 1.0
    // + 500k cached at 1.0 = 0.5
    // + 500k write at 1.0  = 0.5
    // + 0 output            = 0
    const cost = calculateCost(2_000_000, 0, model(), AT, 500_000, 500_000)
    expect(cost).toBeCloseTo(2.0, 9)
  })

  it('small token count rounds correctly', () => {
    // 1 input token at $1/M + 1 output at $2/M = 0.000003
    const cost = calculateCost(1, 1, model(), AT)
    expect(cost).toBeCloseTo(0.000003, 9)
  })
})

describe('calculateCost without a tracked price (ROUT-547)', () => {
  it('returns null for a model with no cost, 0 for a free one', async () => {
    const { calculateCost } = await import('./cost.js')
    const base = { id: 'a', name: 'a', provider: 'omniroute', endpoint: 'http://x', contextWindow: 0 } as never
    expect(calculateCost(1000, 1000, base, AT)).toBeNull()
    expect(calculateCost(1000, 1000, { ...(base as object), cost: { inputPerMillion: 0, outputPerMillion: 0 } } as never, AT)).toBe(0)
  })
})

describe('ratesFor pricing tiers (ROUT-974)', () => {
  const tier = (above: number, inputPerMillion: number, outputPerMillion: number, extra: Partial<PricingTier> = {}): PricingTier =>
    ({ metric: 'context_tokens', above, inputPerMillion, outputPerMillion, ...extra })

  it('base price up to "above" included, the tier above it', () => {
    const price = { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(500_000, 3, 6)] }
    expect(ratesFor(price, 500_000, AT)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(ratesFor(price, 500_001, AT)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
  })

  it('picks the highest "above" exceeded, whatever the list order', () => {
    const price = { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(2_000_000, 5, 10), tier(500_000, 3, 6)] }
    expect(ratesFor(price, 600_000, AT)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
    expect(ratesFor(price, 3_000_000, AT)).toMatchObject({ inputPerMillion: 5, outputPerMillion: 10 })
    expect(ratesFor(price, 2_000_000, AT)).toMatchObject({ inputPerMillion: 3, outputPerMillion: 6 })
  })

  it('cache: a tier uses its own cache rate, or the tier input when it has none, never the base cache rates', () => {
    const withCache = { inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.25, pricingTiers: [tier(100, 3, 6, { cachePerMillion: 0.3 })] }
    expect(ratesFor(withCache, 200, AT)).toEqual({ inputPerMillion: 3, outputPerMillion: 6, cachePerMillion: 0.3 })
    const noCache = { inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.25, pricingTiers: [tier(100, 3, 6)] }
    const rates = ratesFor(noCache, 200, AT)
    expect(rates.cachePerMillion).toBeUndefined()
    expect(rates.cacheWritePerMillion).toBeUndefined()
    // 200 input, 100 cached (read at tier input 3), 100 written (at tier input 3), 0 output
    expect(calculateCost(200, 0, { id: 'tier-cache', cost: noCache } as ModelConfig, AT, 100, 100)).toBeCloseTo(200 / 1_000_000 * 3, 9)
  })

  it('a tier-priced call bills the tier rates in calculateCost', () => {
    const m = { id: 'tier-cost', cost: { inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(500_000, 3, 6)] } } as ModelConfig
    // 1M input at 3/M + 1M output at 6/M = 9; the base would give 3
    expect(calculateCost(1_000_000, 1_000_000, m, AT)).toBeCloseTo(9, 9)
    expect(calculateCost(400_000, 1_000_000, m, AT)).toBeCloseTo(0.4 + 2 + 0, 9)
  })

  it('ignores tiers of another metric or with non-finite prices, and an empty list', () => {
    const base = { inputPerMillion: 1, outputPerMillion: 2 }
    expect(ratesFor({ ...base, pricingTiers: [{ ...tier(10, 9, 9), metric: 'cost' }] }, 1_000, AT)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [tier(10, Number.NaN, 9)] }, 1_000, AT)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [tier(10, 9, 9, { cachePerMillion: Number.NaN })] }, 1_000, AT)).toMatchObject({ inputPerMillion: 1 })
    expect(ratesFor({ ...base, pricingTiers: [] }, 1_000_000, AT)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(ratesFor(base, 1_000_000, AT)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
  })
})

describe('averagePricePerMillion (ROUT-1067)', () => {
  it('averages input and output; 0 is free', () => {
    expect(averagePricePerMillion({ inputPerMillion: 3, outputPerMillion: 15 }, AT)).toBe(9)
    expect(averagePricePerMillion({ inputPerMillion: 0, outputPerMillion: 0 }, AT)).toBe(0)
  })

  it.each([undefined, {}, { inputPerMillion: 1 }, { inputPerMillion: Number.NaN, outputPerMillion: 1 }, { inputPerMillion: -1, outputPerMillion: 1 }])('is unknown, never 0, for %o', (cost) => {
    expect(averagePricePerMillion(cost, AT)).toBeNull()
  })
})

describe('time-of-day price windows (ROUT-1041)', () => {
  // DeepSeek-like flash model: 0.30/1.20 peak, 0.15/0.60 off-peak 16:30-00:30 UTC
  const offPeak: PriceWindow = { label: 'off-peak', from: '16:30', to: '00:30', timezone: 'UTC', inputPerMillion: 0.15, outputPerMillion: 0.6 }
  const flash = { id: 'flash', cost: { inputPerMillion: 0.3, outputPerMillion: 1.2, cachePerMillion: 0.03, cacheWritePerMillion: 0.5, pricingSchedule: [offPeak] } } as unknown as ModelConfig
  const IN = new Date('2026-12-07T17:00:00Z')
  const OUT = new Date('2026-12-07T12:00:00Z')

  it('costs an off-peak call at the window price and a peak call at the base price', () => {
    expect(calculateCost(1_000_000, 1_000_000, flash, IN)).toBeCloseTo(0.75, 9)
    expect(calculateCost(1_000_000, 1_000_000, flash, OUT)).toBeCloseTo(1.5, 9)
    expect(ratesFor(flash.cost!, 10, IN)).toEqual({ inputPerMillion: 0.15, outputPerMillion: 0.6, cachePerMillion: undefined, cacheWritePerMillion: undefined, window: 'off-peak' })
    expect(ratesFor(flash.cost!, 10, OUT).window).toBeUndefined()
  })

  it('bills cache reads and writes at the window rates, or its input rate when absent', () => {
    // 1M plain + 1M cache read + 1M cache write at the window input 0.15 (no window cache rates)
    expect(calculateCost(3_000_000, 0, flash, IN, 1_000_000, 1_000_000)).toBeCloseTo(0.45, 9)
    const withCache = { ...flash, cost: { ...flash.cost!, pricingSchedule: [{ ...offPeak, cachePerMillion: 0.01, cacheWritePerMillion: 0.2 }] } } as ModelConfig
    expect(calculateCost(3_000_000, 0, withCache, IN, 1_000_000, 1_000_000)).toBeCloseTo(0.15 + 0.01 + 0.2, 9)
  })

  it('uses the window tiers above and below their threshold, the model tiers outside', () => {
    const tier = (above: number, i: number, o: number): PricingTier => ({ metric: 'context_tokens', above, inputPerMillion: i, outputPerMillion: o })
    const price: TokenCost = {
      inputPerMillion: 1, outputPerMillion: 2, pricingTiers: [tier(100_000, 2, 4)],
      pricingSchedule: [{ ...offPeak, inputPerMillion: 0.5, outputPerMillion: 1, pricingTiers: [tier(100_000, 1, 2)] }],
    }
    expect(ratesFor(price, 50_000, IN)).toMatchObject({ inputPerMillion: 0.5, outputPerMillion: 1, window: 'off-peak' })
    expect(ratesFor(price, 150_000, IN)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2, window: 'off-peak' })
    expect(ratesFor(price, 150_000, OUT)).toMatchObject({ inputPerMillion: 2, outputPerMillion: 4 })
    expect(ratesFor(price, 50_000, OUT)).toMatchObject({ inputPerMillion: 1, outputPerMillion: 2 })
  })

  it('averages the window price for comparisons', () => {
    expect(averagePricePerMillion(flash.cost, IN)).toBeCloseTo(0.375, 9)
    expect(averagePricePerMillion(flash.cost, OUT)).toBeCloseTo(0.75, 9)
  })

  it('ignores an invalid schedule from a hand-written config: base price, one warning per model', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bad = { id: 'bad-schedule', cost: { inputPerMillion: 1, outputPerMillion: 2, pricingSchedule: [offPeak, { ...offPeak, from: '17:00', to: '18:00' }] } } as unknown as ModelConfig
    expect(calculateCost(1_000_000, 0, bad, IN)).toBe(1)
    expect(calculateCost(1_000_000, 0, bad, IN)).toBe(1)
    const messages = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('bad-schedule'))
    expect(messages).toEqual(['[cost] model "bad-schedule" has an invalid pricingSchedule (cost.pricingSchedule[1]: Price window 2 ("off-peak") overlaps Price window 1 ("off-peak")): price windows ignored, base price applies'])
    warn.mockRestore()
  })
})
