import { describe, it, expect, beforeEach } from 'vitest'
import { PASSTHROUGH_MODEL_ID, type CompactorConfig, type ModelConfig, type RouterConfig } from '@routerly/shared'
import { writeConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { routerCacheSettings } from './prompt-cache.js'

const cached: ModelConfig = { id: 'a/claude', name: 'claude', provider: 'anthropic', endpoint: 'https://api.anthropic.com', cost: { inputPerMillion: 3, outputPerMillion: 15 } }
const plain: ModelConfig = { id: 'p/plain', name: 'plain', provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 } }
const steps = { steps: [{ id: 'ccr' as const, enabled: true }, { id: 'rtk' as const, enabled: true }] }
const compactor = (over: Partial<CompactorConfig> = {}): CompactorConfig => ({ enabled: true, mode: 'always', policies: [{ id: 'condense', enabled: true }], ...over })
const router = (over: Partial<RouterConfig> = {}): RouterConfig => ({
  id: 'r', name: 'r', tokens: [], members: [], policies: [], models: [{ modelId: cached.id }, { modelId: plain.id }], ...over,
})

beforeEach(async () => {
  const { instances, connections } = splitModelsIntoInstancesConnections([cached, plain])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [])
})

describe('routerCacheSettings (ROUT-1070)', () => {
  it('states both inhibitions off when the router stores none, and omits what does not run', async () => {
    expect(await routerCacheSettings(router())).toEqual({
      inhibitCacheRewrites: false,
      inhibitCostlierModels: false,
      models: [{ modelId: cached.id, hasPromptCache: true }, { modelId: plain.id, hasPromptCache: false }],
    })
  })

  it('names the optimizer steps skipped to keep the cache and when the compactor waits', async () => {
    const settings = await routerCacheSettings(router({ inhibitCacheRewrites: true, inhibitCostlierModels: true, optimizersEnabled: true, optimizers: steps, compactor: compactor() }))
    expect(settings.inhibitCostlierModels).toBe(true)
    expect(settings.optimizers?.mode).toBe('protected')
    expect(settings.optimizers?.steps.map((s) => [s.id, s.skipped])).toEqual([['ccr', true], ['rtk', false]])
    expect(settings.compactor).toEqual({ mode: 'always', waitsForLimit: true, triggerPercent: 90 })
  })

  it('a target above 90% is the trigger', async () => {
    const settings = await routerCacheSettings(router({ inhibitCacheRewrites: true, compactor: compactor({ mode: 'over-threshold', targetPercent: 95 }) }))
    expect(settings.compactor).toEqual({ mode: 'over-threshold', waitsForLimit: true, triggerPercent: 95 })
  })

  it.each([
    ['mode if-needed', { inhibitCacheRewrites: true, compactor: compactor({ mode: 'if-needed' }) }],
    ['nothing inhibited', { compactor: compactor() }],
    ['no model with prompt cache', { inhibitCacheRewrites: true, models: [{ modelId: plain.id }], compactor: compactor() }],
  ])('the compactor does not wait: %s', async (_name, over) => {
    const settings = await routerCacheSettings(router(over as Partial<RouterConfig>))
    expect(settings.compactor?.waitsForLimit).toBe(false)
    expect(settings.compactor).not.toHaveProperty('triggerPercent')
  })

  it.each([
    ['off', compactor({ enabled: false })],
    ['never', compactor({ mode: 'never' })],
    ['without a policy on', compactor({ policies: [{ id: 'condense', enabled: false }] })],
  ])('leaves out a compactor that is %s', async (_name, cfg) => {
    expect(await routerCacheSettings(router({ compactor: cfg }))).not.toHaveProperty('compactor')
  })

  it('no model with prompt cache: nothing is skipped', async () => {
    const settings = await routerCacheSettings(router({ inhibitCacheRewrites: true, optimizersEnabled: true, optimizers: steps, models: [{ modelId: plain.id }] }))
    expect(settings.optimizers).toMatchObject({ mode: 'none' })
    expect(settings.optimizers?.steps.some((s) => s.skipped)).toBe(false)
  })

  it('optimizers switched off: no optimizers field', async () => {
    expect(await routerCacheSettings(router({ optimizers: steps }))).not.toHaveProperty('optimizers')
  })

  it('a model that is not configured is unknown; the pass-through entry has prompt cache', async () => {
    const settings = await routerCacheSettings(router({ kind: 'passthrough', models: [{ modelId: 'gone/model' }, { modelId: PASSTHROUGH_MODEL_ID }], compactor: compactor() }))
    expect(settings.models).toEqual([{ modelId: 'gone/model', hasPromptCache: null }, { modelId: PASSTHROUGH_MODEL_ID, hasPromptCache: true }])
    expect(settings).not.toHaveProperty('compactor')
  })

  it('an orchestrator lists no model and has no compactor', async () => {
    const settings = await routerCacheSettings(router({ kind: 'orchestrator', candidates: [], compactor: compactor() }))
    expect(settings.models).toEqual([])
    expect(settings).not.toHaveProperty('compactor')
  })
})
