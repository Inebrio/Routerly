import { describe, it, expect } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { modelSlotValues } from './model-refs.js'

describe('modelSlotValues', () => {
  it('finds models in scalar slots, fallback lists and model objects, with their path', () => {
    const router = {
      name: 'gpt-4o', description: 'm1', slug: 'm1', id: 'm1',
      routingModelId: 'm1', fallbackRoutingModelIds: ['m2', 'm3'],
      models: [{ modelId: 'm4', prompt: 'm5' }, { modelId: PASSTHROUGH_MODEL_ID }],
      policies: [{ type: 'llm', config: { model: 'm6', fallbackModelIds: ['m7'] } }],
      exceptions: [{ match: 'x', targetModelId: 'm8' }],
      compactor: { summaryModelId: 'm9', summaryFallbackModelIds: ['m10'] },
      auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['m11'] },
      optimizers: [{ type: 'compress', model: 'checkpoint-not-a-model' }],
    }
    expect(modelSlotValues(router)).toEqual([
      { path: 'routingModelId', id: 'm1' },
      { path: 'fallbackRoutingModelIds[0]', id: 'm2' },
      { path: 'fallbackRoutingModelIds[1]', id: 'm3' },
      { path: 'models[0].modelId', id: 'm4' },
      { path: 'policies[0].config.model', id: 'm6' },
      { path: 'policies[0].config.fallbackModelIds[0]', id: 'm7' },
      { path: 'exceptions[0].targetModelId', id: 'm8' },
      { path: 'compactor.summaryModelId', id: 'm9' },
      { path: 'compactor.summaryFallbackModelIds[0]', id: 'm10' },
      { path: 'auxiliaryRequests.modelIds[0]', id: 'm11' },
    ])
  })

  it('a token model limit and an experiment judge are model references', () => {
    expect(modelSlotValues({ tokens: [{ id: 't', models: [{ modelId: 'm1' }] }], judge: { modelId: 'j' } }).map(r => r.id)).toEqual(['m1', 'j'])
  })

  it('label keys holding text are never references, a record under such a key is walked', () => {
    expect(modelSlotValues({ name: 'x', label: 'y', intents: { name: { modelId: 'm1' } } })).toEqual([{ path: 'intents.name.modelId', id: 'm1' }])
  })
})
