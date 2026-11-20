import { describe, it, expect, vi } from 'vitest'

vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModelsIncludingDisabled: vi.fn().mockResolvedValue([
    { id: 'anthropic-oauth/claude-haiku-5-5', provider: 'anthropic-oauth' },
    { id: 'anthropic/claude-haiku-5-5', provider: 'anthropic' },
  ]),
}))

import { validateRoutingModels } from './validate-routing-models.js'

describe('validateRoutingModels', () => {
  it('rejects an anthropic-oauth routing model', async () => {
    const msg = await validateRoutingModels({ routingModelId: 'anthropic-oauth/claude-haiku-5-5' })
    expect(msg).toMatch(/anthropic-oauth/)
  })
  it('rejects it inside an llm policy fallback list', async () => {
    const msg = await validateRoutingModels({ policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'anthropic/claude-haiku-5-5', fallbackModelIds: ['anthropic-oauth/claude-haiku-5-5'] } } as any] })
    expect(msg).toMatch(/anthropic-oauth/)
  })
  it('rejects it as guardrail judge or fallback, only when added', async () => {
    const g = (modelId: string) => ({ guardrails: { rules: [{ config: { modelId, fallbackModelIds: [] } }] } })
    expect(await validateRoutingModels(g('anthropic-oauth/claude-haiku-5-5'))).toMatch(/anthropic-oauth/)
    expect(await validateRoutingModels(g('anthropic-oauth/claude-haiku-5-5'), g('anthropic-oauth/claude-haiku-5-5'))).toBeNull()
    expect(await validateRoutingModels(g('anthropic/claude-haiku-5-5'))).toBeNull()
  })
  it('rejects an unregistered guardrail model, fallback or embedding, only when added', async () => {
    const g = (c: object) => ({ guardrails: { rules: [{ config: c }] } })
    expect(await validateRoutingModels(g({ modelId: 'nope/x' }))).toMatch(/Guardrail model not in the model registry: nope\/x/)
    expect(await validateRoutingModels(g({ modelId: 'anthropic/claude-haiku-5-5', fallbackModelIds: ['nope/y'] }))).toMatch(/nope\/y/)
    expect(await validateRoutingModels(g({ embeddingModelId: 'nope/e' }))).toMatch(/nope\/e/)
    expect(await validateRoutingModels(g({ modelId: 'nope/x' }), g({ modelId: 'nope/x' }))).toBeNull()
  })
  it('accepts an API-key model', async () => {
    expect(await validateRoutingModels({ routingModelId: 'anthropic/claude-haiku-5-5' })).toBeNull()
  })
  it('keeps a legacy record editable (id already present)', async () => {
    const src = { routingModelId: 'anthropic-oauth/claude-haiku-5-5' }
    expect(await validateRoutingModels(src, src)).toBeNull()
  })
})
