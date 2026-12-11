import { describe, it, expect } from 'vitest'
import type { ModelConfig } from '@routerly/shared'
import { inertiaScores, inertiaSettings } from './inertia.js'
import type { ConversationTurn } from '../conversationCache.js'

const NOW = 1_700_000_000_000
const MIN = 60_000
const cost = { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 }
const cheap = { inputPerMillion: 0.3, outputPerMillion: 1.5, cachePerMillion: 0.03, cacheWritePerMillion: 0.375 }

const anthropic = (id: string, c: ModelConfig['cost'] = cost) => ({ id, provider: 'anthropic', cost: c }) as unknown as ModelConfig
const plain = (id: string, c: ModelConfig['cost'] | null = { inputPerMillion: 1, outputPerMillion: 2 }) => ({ id, provider: 'custom', ...(c ? { cost: c } : {}) }) as unknown as ModelConfig

const turn = (cached: { model: string; tokens: number; ageMin: number }[], over: Partial<ConversationTurn> = {}): ConversationTurn => ({
  storeSlot: 's', lookupSlot: 's', expectedKey: '', inputsKey: 'k', ttlMs: 5 * MIN,
  cached: cached.map(c => ({ model: c.model, contextTokens: c.tokens, ts: NOW - c.ageMin * MIN })), ...over,
})
const run = (models: ModelConfig[], t: ConversationTurn | undefined, cfg: Record<string, unknown> = {}, request: { max_tokens?: number } = {}) =>
  inertiaScores({ models, turn: t, request, settings: inertiaSettings(cfg), now: NOW })
const point = (r: ReturnType<typeof run>, id: string) => r.routing.find(e => e.model === id)!.point

describe('inertia policy (ROUT-1201)', () => {
  it('valid cache: the cached model gains, the others lose; expired cache abstains', () => {
    const models = [anthropic('a'), anthropic('b')]
    const valid = run(models, turn([{ model: 'a', tokens: 100_000, ageMin: 1 }]))
    expect(point(valid, 'a')).toBe(1)
    expect(point(valid, 'b')).toBe(0)
    const expired = run(models, turn([{ model: 'a', tokens: 100_000, ageMin: 6 }]))
    expect(expired.routing.map(e => e.point)).toEqual([0.5, 0.5])
    expect(run(models, undefined).routing.map(e => e.point)).toEqual([0.5, 0.5])
  })

  it('strength is proportional to the context length', () => {
    const models = [anthropic('a'), anthropic('b')]
    const short = run(models, turn([{ model: 'a', tokens: 10_000, ageMin: 0 }]))
    expect(point(short, 'a')).toBeCloseTo(0.55)
    expect(point(short, 'b')).toBeCloseTo(0.45)
    expect(run(models, turn([{ model: 'a', tokens: 500_000, ageMin: 0 }])).routing[0]!.point).toBe(1)
  })

  it('a model without prompt cache never gets the advantage', () => {
    const r = run([plain('p'), anthropic('b')], turn([{ model: 'p', tokens: 100_000, ageMin: 0 }]))
    expect(r.routing.map(e => e.point)).toEqual([0.5, 0.5])
  })

  it('alternation: a cached model that is not the last used gets the advantage', () => {
    const models = [anthropic('a'), anthropic('b')]
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 3 }, { model: 'b', tokens: 100_000, ageMin: 1 }])
    const r = run(models, t)
    expect(point(r, 'a')).toBe(1)
    expect(point(r, 'b')).toBe(1)
    const three = run([anthropic('a'), anthropic('b'), anthropic('c')], t)
    expect(point(three, 'c')).toBe(0)
  })

  it('configured duration and one-hour requests', () => {
    const models = [anthropic('a'), anthropic('b')]
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 8 }])
    expect(point(run(models, t, { ttlMinutes: 10 }), 'a')).toBe(1)
    expect(point(run(models, t), 'a')).toBe(0.5)
    expect(point(run(models, { ...t, ttlMs: 60 * MIN }), 'a')).toBe(1)
    expect(point(run(models, { ...t, stateTtlMs: 60 * MIN }), 'a')).toBe(1)
  })

  it('switch worthwhile: a much cheaper model is neutral, a similar one is penalised', () => {
    const slightly = { ...cost, inputPerMillion: 2.7, outputPerMillion: 13.5, cachePerMillion: 0.27 }
    const models = [anthropic('a'), anthropic('cheap', cheap), anthropic('same'), anthropic('slightly', slightly)]
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }])
    const once = run(models, t)
    expect(point(once, 'same')).toBe(0)
    expect(once.routing.find(e => e.model === 'same')!.detail!.switchWorthwhile).toBe(false)
    // rewrite 100k tokens at the cache write price; one call saves less than that for 'slightly', more for 'cheap'
    expect(point(once, 'cheap')).toBe(0.5)
    // one call repays about 1% of the rewrite: almost the whole penalty
    expect(point(once, 'slightly')).toBeGreaterThan(0)
    expect(point(once, 'slightly')).toBeLessThan(0.01)
    const many = run(models, t, { expectedCalls: 100 })
    expect(point(many, 'slightly')).toBe(0.5)
    expect(many.routing.find(e => e.model === 'cheap')!.detail).toMatchObject({ switchWorthwhile: true, cachedModel: 'a', contextTokens: 100_000, ttlSeconds: 300, cacheAgeSeconds: 0 })
    expect(point(many, 'same')).toBe(0)
  })

  it('a switch that pays at full strength cancels the advantage of staying: the other policies decide (ROUT-1053)', () => {
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }])
    const r = run([anthropic('a'), anthropic('cheap', cheap)], t, { expectedCalls: 100 })
    expect(point(r, 'a')).toBe(0.5)
    expect(point(r, 'cheap')).toBe(0.5)
    expect(r.routing.find(e => e.model === 'a')!.detail).toMatchObject({ strength: 1, unpaidRewrite: 0 })
    expect(r.routing.find(e => e.model === 'cheap')!.detail).toMatchObject({ switchWorthwhile: true, unpaidRewrite: 0 })
  })

  it('continuous point: a saving that repays half of the rewrite gives half of the effect, no jump at S = R (ROUT-1053)', () => {
    // steady cost per call: a 0.04536 $, half 0.03536 $ (saving 0.01 $/call); rewrite of 100k tokens on half: 0.02 $
    const half = { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.2, cacheWritePerMillion: 0.2 }
    const models = [anthropic('a'), anthropic('half', half)]
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }])
    const mid = run(models, t)
    expect(point(mid, 'half')).toBeCloseTo(0.25)
    expect(point(mid, 'a')).toBeCloseTo(0.75)
    expect(mid.routing.find(e => e.model === 'half')!.detail!.unpaidRewrite).toBeCloseTo(0.5)
    // a rewrite just above the saving (0.0105 $) is close to 0.5, at the break-even point (0.01 $) the points meet at 0.5
    const near = run([anthropic('a'), anthropic('half', { ...half, cacheWritePerMillion: 0.105 })], t)
    expect(point(near, 'half')).toBeCloseTo(0.4762, 3)
    expect(point(near, 'a')).toBeCloseTo(0.5238, 3)
    const even = run([anthropic('a'), anthropic('half', { ...half, cacheWritePerMillion: 0.1 })], t)
    expect(point(even, 'half')).toBeCloseTo(0.5)
    expect(point(even, 'a')).toBeCloseTo(0.5)
  })

  it('the cached model is held by the best switch on offer, and by the share of the context it holds (ROUT-1053)', () => {
    const t = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }])
    // 'same' never pays (d = 1), 'cheap' pays (d = 0): the best switch decides
    expect(point(run([anthropic('a'), anthropic('same'), anthropic('cheap', cheap)], t, { expectedCalls: 100 }), 'a')).toBe(0.5)
    expect(point(run([anthropic('a'), anthropic('same')], t, { expectedCalls: 100 }), 'a')).toBe(1)
    // alone, nothing to switch to: full advantage
    expect(point(run([anthropic('a')], t), 'a')).toBe(1)
    // coverage: b holds 50k of a 100k context, at full strength from 20k tokens
    const alt = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }, { model: 'b', tokens: 50_000, ageMin: 0 }])
    const r = run([anthropic('a'), anthropic('b'), anthropic('c')], alt, { fullStrengthTokens: 20_000 })
    expect(point(r, 'a')).toBe(1)
    expect(point(r, 'b')).toBe(0.75)
    expect(r.routing.find(e => e.model === 'b')!.detail).toMatchObject({ strength: 0.5, unpaidRewrite: 1 })
  })

  it('unknown price is unscored with price_unknown; a cached model is scored without a price', () => {
    const models = [anthropic('a'), plain('np', null), { id: 'anth-nop', provider: 'anthropic' } as unknown as ModelConfig]
    const r = run(models, turn([{ model: 'a', tokens: 100_000, ageMin: 0 }]))
    expect(r.unscored).toEqual([{ model: 'np', reason: 'price_unknown' }, { model: 'anth-nop', reason: 'price_unknown' }])
    const noPriceCached = run([{ id: 'a', provider: 'anthropic' } as unknown as ModelConfig, anthropic('b')], turn([{ model: 'a', tokens: 100_000, ageMin: 0 }]))
    expect(point(noPriceCached, 'a')).toBe(1)
    expect(noPriceCached.unscored).toEqual([{ model: 'b', reason: 'price_unknown' }])
  })

  it('settings: defaults and invalid fields', () => {
    expect(inertiaSettings(undefined)).toMatchObject({ ttlMinutes: 5, fullStrengthTokens: 100_000, expectedCalls: 1, invalid: false })
    expect(inertiaSettings({ ttlMinutes: 99, expectedCalls: 3 })).toMatchObject({ ttlMinutes: 5, expectedCalls: 3, invalid: true })
  })
})

describe('inertia mode (ROUT-1214)', () => {
  const slightly = { ...cost, inputPerMillion: 2.7, outputPerMillion: 13.5, cachePerMillion: 0.27 }
  const models = [anthropic('a'), anthropic('cheap', cheap), anthropic('same'), anthropic('slightly', slightly)]
  const warm = turn([{ model: 'a', tokens: 100_000, ageMin: 0 }])

  it('settings carry a valid mode and never invent one', () => {
    expect(inertiaSettings({ mode: 'always' }).mode).toBe('always')
    expect(inertiaSettings({ mode: 'savings' }).mode).toBe('savings')
    expect(inertiaSettings({}).mode).toBeUndefined()
    expect(inertiaSettings(undefined).mode).toBeUndefined()
    expect(inertiaSettings({ mode: 'bogus' }).mode).toBeUndefined()
    expect(inertiaSettings({ mode: 'bogus' }).invalid).toBe(true)
  })

  it('savings, warm cache: candidates whose switch does not pay go to demotes, never excluded, never the cached model', () => {
    const r = run(models, warm, { mode: 'savings' })
    expect(r.demotes).toEqual(['same', 'slightly'])
    expect(r.demotes).not.toContain('a')
    expect(r.routing.find(e => e.model === 'cheap')!.detail).toMatchObject({ switchWorthwhile: true, rewriteCost: expect.any(Number), expectedSaving: expect.any(Number) })
    expect(r.routing.find(e => e.model === 'same')!.detail).toMatchObject({ switchWorthwhile: false })
    // more expected calls make the slightly cheaper model pay: it leaves the demotes
    expect(run(models, warm, { mode: 'savings', expectedCalls: 100 }).demotes).toEqual(['same'])
  })

  it('savings: an unknown price is unscored and demoted', () => {
    const r = run([anthropic('a'), plain('np', null)], warm, { mode: 'savings' })
    expect(r.unscored).toEqual([{ model: 'np', reason: 'price_unknown' }])
    expect(r.demotes).toEqual(['np'])
  })

  it('savings, cold cache or expired: abstains with reason no_cache, no demote', () => {
    for (const t of [undefined, turn([{ model: 'a', tokens: 100_000, ageMin: 6 }]), turn([])]) {
      const r = run(models, t, { mode: 'savings' })
      expect(r.demotes).toBeUndefined()
      expect(r.routing.map(e => e.point)).toEqual([0.5, 0.5, 0.5, 0.5])
      expect(r.routing.every(e => e.detail?.reason === 'no_cache')).toBe(true)
    }
  })

  it('without a mode: same points as before and never a demote (an absent mode is not savings)', () => {
    for (const cfg of [{}, { expectedCalls: 1 }, { mode: 'bogus' }]) {
      const r = run(models, warm, cfg)
      expect(r.demotes).toBeUndefined()
      expect(point(r, 'same')).toBe(0)
    }
    expect(run(models, warm).demotes).toBeUndefined()
  })

  it('always: scores like the policy does (the engine holds the model), no demote', () => {
    const r = run(models, warm, { mode: 'always' })
    expect(r.demotes).toBeUndefined()
    // 'cheap' repays the rewrite: the point of staying is neutral, the engine still holds 'a'
    expect(point(r, 'a')).toBe(0.5)
    expect(r.routing.find(e => e.model === 'cheap')!.detail).toMatchObject({ switchWorthwhile: true })
  })
})
