import { describe, it, expect, vi } from 'vitest'

// api.ts pulls the whole service graph: the pure helper is what is under test.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
import { buildCost } from './api.js'
import type { ModelInstance } from '@routerly/shared'

const inst = (cost?: ModelInstance['cost']): ModelInstance => ({ id: 'm', connectionId: 'c', upstreamModelId: 'm', contextWindow: 0, ...(cost ? { cost } : {}) })

describe('buildCost (price not tracked, ROUT-547)', () => {
  it('no price fields and none stored = not tracked, never a 0', () => {
    expect(buildCost({}, undefined)).toEqual({ cost: undefined })
    expect(buildCost({}, inst())).toEqual({ cost: undefined })
  })
  it('keeps the stored price when the body sends no price', () => {
    const c = { inputPerMillion: 1, outputPerMillion: 2 }
    expect(buildCost({}, inst(c))).toEqual({ cost: c })
  })
  it('cost: null (priceUntracked) removes the stored price', () => {
    expect(buildCost({ priceUntracked: true }, inst({ inputPerMillion: 1, outputPerMillion: 2 }))).toEqual({ cost: undefined })
  })
  it('cost: null with price fields is a 400 on cost', () => {
    expect(buildCost({ priceUntracked: true, inputPerMillion: 1 }, undefined)).toMatchObject({ fields: ['cost'] })
  })
  it('input without output (and none stored) is a 400 naming the missing field', () => {
    expect(buildCost({ inputPerMillion: 1 }, undefined)).toMatchObject({ fields: ['outputPerMillion'] })
    expect(buildCost({ outputPerMillion: 1 }, inst())).toMatchObject({ fields: ['inputPerMillion'] })
  })
  it('a price of 0 is a real price (free)', () => {
    expect(buildCost({ inputPerMillion: 0, outputPerMillion: 0 }, undefined)).toEqual({ cost: { inputPerMillion: 0, outputPerMillion: 0 } })
  })
  it('merges onto the stored price: omitted unchanged, cache null removes it, full body replaces the tiers', () => {
    const stored = inst({ inputPerMillion: 1, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.2, pricingTiers: [{ metric: 'input', above: 10, inputPerMillion: 3, outputPerMillion: 4 }] })
    expect(buildCost({ inputPerMillion: 5 }, stored)).toEqual({ cost: { inputPerMillion: 5, outputPerMillion: 2, cachePerMillion: 0.1, cacheWritePerMillion: 1.2, pricingTiers: stored.cost!.pricingTiers } })
    expect(buildCost({ cachePerMillion: null }, stored)).toEqual({ cost: { inputPerMillion: 1, outputPerMillion: 2, cacheWritePerMillion: 1.2, pricingTiers: stored.cost!.pricingTiers } })
    expect(buildCost({ inputPerMillion: 5, outputPerMillion: 6 }, stored)).toEqual({ cost: { inputPerMillion: 5, outputPerMillion: 6, cachePerMillion: 0.1, cacheWritePerMillion: 1.2 } })
  })
})
