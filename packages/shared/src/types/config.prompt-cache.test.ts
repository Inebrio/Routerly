import { describe, it, expect } from 'vitest'
import { modelHasPromptCache } from './config.js'
import type { Provider, TokenCost } from './config.js'

const price = (extra: Partial<TokenCost> = {}): TokenCost => ({ inputPerMillion: 3, outputPerMillion: 15, ...extra })

describe('modelHasPromptCache (ROUT-1065)', () => {
  it('is true for the Anthropic providers, whatever the price', () => {
    expect(modelHasPromptCache({ provider: 'anthropic' })).toBe(true)
    expect(modelHasPromptCache({ provider: 'anthropic-oauth', cost: price() })).toBe(true)
  })

  it('is true for a model that prices a cache read below its input price', () => {
    expect(modelHasPromptCache({ provider: 'openai', cost: price({ cachePerMillion: 1.5 }) })).toBe(true)
    expect(modelHasPromptCache({ provider: 'openai', cost: price({ cachePerMillion: 0 }) })).toBe(true)
  })

  it('is false when the cache read price is not below the input price', () => {
    expect(modelHasPromptCache({ provider: 'openai', cost: price({ cachePerMillion: 3 }) })).toBe(false)
    expect(modelHasPromptCache({ provider: 'openai', cost: price({ cachePerMillion: 4 }) })).toBe(false)
  })

  it('is false for a model with no price at all', () => {
    expect(modelHasPromptCache({ provider: 'openai' })).toBe(false)
    expect(modelHasPromptCache({ provider: 'openai', cost: undefined })).toBe(false)
  })

  it('is false for a priced model with no cache price, e.g. a local Ollama model', () => {
    expect(modelHasPromptCache({ provider: 'ollama' })).toBe(false)
    expect(modelHasPromptCache({ provider: 'ollama', cost: price() })).toBe(false)
  })

  it('does not treat other providers as cache-capable by name', () => {
    const others: Provider[] = ['openai', 'gemini', 'mistral', 'ollama', 'custom']
    for (const provider of others) expect(modelHasPromptCache({ provider })).toBe(false)
  })
})
