import { describe, it, expect } from 'vitest'
import type { LimitSnapshot } from '../budget/budget.js'
import { describeLimitBlock, limitNames, LimitsExceededError } from './limit-block.js'

const snap = (over: Partial<LimitSnapshot> = {}): LimitSnapshot => ({
  metric: 'cost', window: 'daily', value: 1, current: 7.77, remaining: -6.77, source: 'estimated', resetsAt: '2026-12-11T00:00:00.000Z', ...over,
})
const user = (over: Partial<LimitSnapshot> = {}) => snap({ level: 'user', user: 'a@x.io', ...over })
const model = (over: Partial<LimitSnapshot> = {}) => snap({ level: 'model', model: 'gpt', ...over })
const group = (over: Partial<LimitSnapshot> = {}) => snap({ group: 'team-a', ...over })
const undated = (v: LimitSnapshot) => { const { resetsAt: _, ...rest } = v; return rest }
const text = (v: LimitSnapshot[], within = '') => describeLimitBlock(v, within)

describe('describeLimitBlock', () => {
  it('names the user, the configured limit and the reset, never the consumption', () => {
    expect(text([user()])).toBe('Usage limit exceeded for user a@x.io: daily limit of $1.00 reached. Resets at 2026-12-11T00:00:00.000Z.')
  })

  it('names the model, the group, and the group scope of a spend limit', () => {
    expect(text([model()])).toContain('for model gpt: ')
    expect(text([group()])).toContain('for group team-a: ')
    expect(text([user({ group: 'team-a' })])).toContain('for user a@x.io in group team-a: ')
    expect(text([model({ group: 'team-a' })])).toContain('for model gpt in group team-a: ')
  })

  it('a router, token or global limit (no level, no group) is a model limit', () => {
    expect(text([snap({ model: 'gpt' })])).toContain('for model gpt: ')
  })

  it('writes amounts as money and counts as plain integers', () => {
    expect(text([user({ value: 0.0042 })])).toContain('daily limit of $0.0042 reached')
    expect(text([user({ metric: 'total_tokens', value: 1000000 })])).toContain('daily limit of 1000000 tokens reached')
    expect(text([user({ metric: 'calls', value: 50 })])).toContain('daily limit of 50 requests reached')
    expect(text([user({ metric: 'input_tokens', value: 10 })])).toContain('daily limit of 10 input tokens reached')
    expect(text([user({ metric: 'calls', value: 1 })])).toContain('daily limit of 1 request reached')
  })

  it('names the level that resets last, whatever the order', () => {
    const late = model({ resetsAt: '2027-01-01T00:00:00.000Z' })
    expect(text([user(), late])).toContain('for model gpt: ')
    expect(text([late, user()])).toContain('for model gpt: ')
  })

  it('on a tie names what covers more calls: the group, then the user, then a limit on one model', () => {
    expect(text([model(), user(), group()])).toContain('for group team-a: ')
    expect(text([model(), user()])).toContain('for user a@x.io: ')
    expect(text([user({ model: 'gpt' }), group()])).toContain('for group team-a: ')
    // A user limit scoped to a group covers that user only.
    expect(text([user({ group: 'team-a' }), group()])).toContain('for group team-a: ')
  })

  it('a limit with nothing to reset outlasts the others and says no reset time', () => {
    const t = text([user(), undated(group())])
    expect(t).toBe('Usage limit exceeded for group team-a: daily limit of $1.00 reached.')
  })

  it('names the model too when the user limit covers one model only', () => {
    expect(text([user({ model: 'gpt' })])).toContain('for user a@x.io on model gpt: ')
    expect(text([user({ model: 'gpt', group: 'team-a' })])).toContain('for user a@x.io on model gpt in group team-a: ')
  })

  it('on a tie the user limit on every model is named before the one on a single model', () => {
    expect(text([user({ model: 'gpt' }), user()])).toContain('for user a@x.io: ')
  })

  it('keeps the within-price note, and falls back to the old text without violations', () => {
    expect(text([user()], ' that costs no more than the requested model')).toMatch(/ that costs no more than the requested model\.$/)
    expect(text([])).toBe('Usage limit exceeded for every model of this router.')
  })

  it('the error keeps the message the passthrough fallback matches', () => {
    expect(new LimitsExceededError(': x', [user()]).message).toBe('all_models_limits_exceeded: x')
  })
})

describe('limitNames', () => {
  it('copies only the level fields a snapshot has', () => {
    expect(limitNames(user())).toEqual({ level: 'user', user: 'a@x.io', resetsAt: '2026-12-11T00:00:00.000Z' })
    expect(limitNames(undated(snap()))).toEqual({})
  })
})
