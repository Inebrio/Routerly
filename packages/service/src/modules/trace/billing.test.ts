import { describe, it, expect } from 'vitest'
import { billingOf } from './billing.js'

describe('billingOf', () => {
  it('marks subscription models only', () => {
    expect(billingOf({ provider: 'anthropic-oauth' })).toEqual({ billing: 'subscription' })
    expect(billingOf({ provider: 'github-copilot', cost: null })).toEqual({ billing: 'subscription' })
    expect(billingOf({ provider: 'openai-oauth', cost: { inputPerMillion: 1, outputPerMillion: 2 } })).toEqual({})
    expect(billingOf({ provider: 'openai', cost: { inputPerMillion: 0, outputPerMillion: 0 } })).toEqual({})
  })
})
