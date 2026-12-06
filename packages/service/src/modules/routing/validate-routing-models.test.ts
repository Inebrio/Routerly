import { describe, it, expect, vi } from 'vitest'

vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModelsIncludingDisabled: vi.fn().mockResolvedValue([
    { id: 'anthropic-oauth/claude-haiku-5-5', provider: 'anthropic-oauth' },
    { id: 'anthropic/claude-haiku-5-5', provider: 'anthropic' },
  ]),
}))

import { validateRoutingModels } from './validate-routing-models.js'

describe('validateRoutingModels', () => {
  it('accepts anthropic-oauth as routing model, llm policy fallback and guardrail judge (ROUT-936)', async () => {
    expect(await validateRoutingModels({ routingModelId: 'anthropic-oauth/claude-haiku-5-5' })).toBeNull()
    expect(await validateRoutingModels({ policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'anthropic/claude-haiku-5-5', fallbackModelIds: ['anthropic-oauth/claude-haiku-5-5'] } } as any] })).toBeNull()
    expect(await validateRoutingModels({ guardrails: { rules: [{ config: { modelId: 'anthropic-oauth/claude-haiku-5-5', fallbackModelIds: [] } }] } })).toBeNull()
  })
  it('rejects an unregistered routing model', async () => {
    expect(await validateRoutingModels({ routingModelId: 'nope/r' })).toMatch(/Routing model not in the model registry: nope\/r/)
  })
  it('rejects an unregistered guardrail model, fallback or embedding, only when added', async () => {
    const g = (c: object) => ({ guardrails: { rules: [{ config: c }] } })
    expect(await validateRoutingModels(g({ modelId: 'nope/x' }))).toMatch(/Guardrail model not in the model registry: nope\/x/)
    expect(await validateRoutingModels(g({ modelId: 'anthropic/claude-haiku-5-5', fallbackModelIds: ['nope/y'] }))).toMatch(/nope\/y/)
    expect(await validateRoutingModels(g({ embeddingModelId: 'nope/e' }))).toMatch(/nope\/e/)
    expect(await validateRoutingModels(g({ modelId: 'nope/x' }), g({ modelId: 'nope/x' }))).toBeNull()
  })
  it('rejects an unregistered semantic-intent embedding model, only when added', async () => {
    const sem = (id: string) => ({ policies: [{ type: 'semantic-intent', enabled: true, config: { embedding_model: id } } as any] })
    expect(await validateRoutingModels(sem('nope/e'))).toMatch(/Embedding model not in the model registry: nope\/e/)
    expect(await validateRoutingModels(sem('anthropic/claude-haiku-5-5'))).toBeNull()
    expect(await validateRoutingModels(sem('nope/e'), sem('nope/e'))).toBeNull()
  })
  it('accepts an API-key model', async () => {
    expect(await validateRoutingModels({ routingModelId: 'anthropic/claude-haiku-5-5' })).toBeNull()
  })
  it('keeps a legacy record editable (id already present)', async () => {
    const src = { routingModelId: 'anthropic-oauth/claude-haiku-5-5' }
    expect(await validateRoutingModels(src, src)).toBeNull()
  })
})
