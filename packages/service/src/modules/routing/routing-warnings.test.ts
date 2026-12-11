import { describe, it, expect } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import type { CallConfig, EffectiveModel, ProviderConnection, RouterConfig, RoutingPolicy, RoutingProfile } from '@routerly/shared'
import { computeRoutingWarnings, type RoutingWarningsContext } from './routing-warnings.js'

// Two subscriptions (a flagged custom connection and an OAuth one), one pay-per-use connection.
const connections = [
  { id: 'sub-a', providerId: 'custom', quotaBased: true, enabled: true },
  { id: 'sub-b', providerId: 'anthropic-oauth', enabled: true },
  { id: 'web-c', providerId: 'openai-web', enabled: true },
  { id: 'pay-d', providerId: 'openai', enabled: true },
  { id: 'pay-e', providerId: 'mistral', enabled: true },
  { id: 'flat-f', providerId: 'anthropic-oauth', quotaBased: false, enabled: true },
] as unknown as ProviderConnection[]

const model = (id: string, provider: string, connectionId: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, provider, connectionId, ...extra }) as unknown as EffectiveModel

const models = [
  model('sa/main', 'custom', 'sub-a'),
  model('sa/t1', 'custom', 'sub-a'),
  model('sa/t2', 'custom', 'sub-a'),
  model('sb/reserve', 'anthropic-oauth', 'sub-b'),
  model('sc/web', 'openai-web', 'web-c'),
  model('pd/cheap', 'openai', 'pay-d', { cost: { inputPerMillion: 1, outputPerMillion: 3 } }),
  model('pd/dear', 'openai', 'pay-d', { cost: { inputPerMillion: 10, outputPerMillion: 30 } }),
  model('pd/unpriced', 'openai', 'pay-d'),
  model('pd/embed', 'openai', 'pay-d', { capabilities: { embedding: true }, cost: { inputPerMillion: 0.01, outputPerMillion: 0 } }),
  model('pd/decide', 'openai', 'pay-d', { capabilities: { decision: true }, cost: { inputPerMillion: 0.01, outputPerMillion: 0 } }),
  model('pe/mini', 'mistral', 'pay-e', { cost: { inputPerMillion: 0.2, outputPerMillion: 0.6 } }),
  model('ff/flat', 'anthropic-oauth', 'flat-f'),
]

const ctx = (over: Partial<RoutingWarningsContext> = {}): RoutingWarningsContext => ({ connections, models, registry: true, ...over })

const llm = (config: Record<string, unknown>, enabled = true) => ({ type: 'llm', enabled, config }) as unknown as RoutingPolicy
const router = (modelIds: string[], extra: Partial<RouterConfig> = {}) =>
  ({ id: 'r1', name: 'R', tokens: [], members: [], models: modelIds.map(modelId => ({ modelId })), ...extra }) as unknown as RouterConfig
const profile = (policies: RoutingPolicy[] = [], callConfig?: CallConfig) => ({ id: 'custom', policies, ...(callConfig ? { callConfig } : {}) }) as unknown as RoutingProfile
const codes = (w: { code: string }[]) => w.map(x => x.code)

describe('computeRoutingWarnings', () => {
  it('a healthy set-up (pay-per-use routing model, targets on two connections) has no warning', () => {
    const r = router(['pd/cheap', 'pe/mini'])
    expect(computeRoutingWarnings(r, profile([llm({ routingModelId: 'pe/mini', fallbackModelIds: ['pd/cheap'] })]), ctx())).toEqual([])
  })

  it('routing model on the subscription of a target: shares_subscription with its targets and suggestions', () => {
    const r = router(['sa/t1', 'sa/t2', 'pe/mini'])
    const w = computeRoutingWarnings(r, profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['pd/cheap'] })]), ctx())
    expect(w).toContainEqual({
      code: 'routing_model_shares_subscription', source: 'llm-policy', modelId: 'sa/main', providerId: 'custom',
      connectionId: 'sub-a', targetModelIds: ['sa/t1', 'sa/t2'], suggestedModelIds: ['pe/mini', 'pd/dear', 'ff/flat'],
    })
  })

  it('a routing model on a subscription that serves no target does not share', () => {
    const r = router(['pd/cheap', 'pe/mini'])
    const w = computeRoutingWarnings(r, profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['pd/cheap'] })]), ctx())
    expect(codes(w)).toEqual([])
  })

  it('no reserve at all: routing_model_no_reserve with reserves none', () => {
    const w = computeRoutingWarnings(router(['pd/cheap']), profile([llm({ routingModelId: 'sa/main' })]), ctx())
    expect(w).toEqual([{
      code: 'routing_model_no_reserve', modelId: 'sa/main', providerId: 'custom', connectionId: 'sub-a',
      reserves: 'none', suggestedModelIds: ['pd/cheap', 'pe/mini', 'pd/dear'],
    }])
  })

  it('reserves only on the same connection: reserves same_connection', () => {
    const w = computeRoutingWarnings(router(['pd/cheap']), profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['sa/t1'] })]), ctx())
    expect(w).toHaveLength(1)
    expect(w[0]).toMatchObject({ code: 'routing_model_no_reserve', reserves: 'same_connection' })
  })

  it('a reserve on another connection is enough: no warning', () => {
    const w = computeRoutingWarnings(router(['pd/cheap']), profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['sa/t1', 'pd/cheap'] })]), ctx())
    expect(w).toEqual([])
  })

  it('a pay-per-use routing model without reserve is not a subscription problem', () => {
    expect(computeRoutingWarnings(router(['pe/mini']), profile([llm({ routingModelId: 'pd/cheap' })]), ctx())).toEqual([])
  })

  it('a main model that is not routable hands over to the first reserve, which then is the main', () => {
    const r = router(['sb/reserve', 'pe/mini'])
    const w = computeRoutingWarnings(r, profile([llm({ routingModelId: 'gone/model', fallbackModelIds: ['sa/main', 'pd/cheap'] })]), ctx())
    // sa/main is the main now and pd/cheap is on another connection: no warning, and the missing model never raises one.
    expect(w).toEqual([])
    const alone = computeRoutingWarnings(router(['sa/t1']), profile([llm({ routingModelId: 'gone/model', fallbackModelIds: ['sa/main'] })]), ctx())
    expect(codes(alone).sort()).toEqual(['routing_model_no_reserve', 'routing_model_shares_subscription', 'targets_single_subscription'])
    expect(alone.find(x => x.code === 'routing_model_no_reserve')).toMatchObject({ modelId: 'sa/main' })
  })

  it('a chain with no routable model gives no routing-model warning', () => {
    expect(computeRoutingWarnings(router(['pd/cheap']), profile([llm({ routingModelId: 'gone/model' })]), ctx())).toEqual([])
  })

  it('no llm policy, or a disabled one: no routing-model warning', () => {
    const r = router(['pd/cheap', 'pe/mini'], { routingModelId: 'sa/main' })
    expect(computeRoutingWarnings(r, profile([]), ctx())).toEqual([])
    expect(computeRoutingWarnings(r, profile([llm({ routingModelId: 'sa/main' }, false)]), ctx())).toEqual([])
  })

  it('an llm policy without its own model reads the router default, like the routing does', () => {
    const r = router(['pd/cheap'], { routingModelId: 'sa/main', fallbackRoutingModelIds: [] })
    expect(codes(computeRoutingWarnings(r, profile([llm({})]), ctx()))).toEqual(['routing_model_no_reserve'])
  })

  it('call configuration with an llm policy: shares_subscription with source call-config; never no_reserve', () => {
    const cc = { enabled: true, tiers: {}, policies: [{ type: 'llm', enabled: true, config: { model: 'sa/main' } }] } as unknown as CallConfig
    const w = computeRoutingWarnings(router(['sa/t1', 'pe/mini']), profile([], cc), ctx())
    expect(w).toEqual([expect.objectContaining({ code: 'routing_model_shares_subscription', source: 'call-config', modelId: 'sa/main', targetModelIds: ['sa/t1'] })])
  })

  it('a disabled call configuration or a disabled llm call policy raises nothing', () => {
    const base = { tiers: {}, policies: [{ type: 'llm', enabled: true, config: { model: 'sa/main' } }] }
    expect(computeRoutingWarnings(router(['sa/t1', 'pe/mini']), profile([], { ...base, enabled: false } as unknown as CallConfig), ctx())).toEqual([])
    const off = { enabled: true, tiers: {}, policies: [{ type: 'llm', enabled: false, config: { model: 'sa/main' } }] } as unknown as CallConfig
    expect(computeRoutingWarnings(router(['sa/t1', 'pe/mini']), profile([], off), ctx())).toEqual([])
  })

  it('every target on one subscription: targets_single_subscription', () => {
    const w = computeRoutingWarnings(router(['sa/t1', 'sa/t2']), profile(), ctx())
    expect(w).toEqual([{
      code: 'targets_single_subscription', providerId: 'custom', connectionId: 'sub-a',
      targetModelIds: ['sa/t1', 'sa/t2'], suggestedModelIds: ['pe/mini', 'pd/cheap', 'pd/dear'],
    }])
  })

  it('targets on two connections, or on a pay-per-use one: no warning', () => {
    expect(computeRoutingWarnings(router(['sa/t1', 'sb/reserve']), profile(), ctx())).toEqual([])
    expect(computeRoutingWarnings(router(['pd/cheap']), profile(), ctx())).toEqual([])
    expect(computeRoutingWarnings(router([]), profile(), ctx())).toEqual([])
  })

  it('the passthrough sentinel silences targets_single_subscription: the client credential is unknown', () => {
    const w = computeRoutingWarnings(router([PASSTHROUGH_MODEL_ID, 'sa/t1']), profile(), ctx())
    expect(w).toEqual([])
  })

  it('a web provider counts as a subscription; an explicit quotaBased false never does', () => {
    expect(codes(computeRoutingWarnings(router(['sc/web']), profile(), ctx()))).toEqual(['targets_single_subscription'])
    expect(computeRoutingWarnings(router(['ff/flat']), profile(), ctx())).toEqual([])
  })

  it('a disabled target row is not a target', () => {
    const r = router(['sa/t1', 'pd/cheap']); r.models[1] = { modelId: 'pd/cheap', enabled: false }
    expect(codes(computeRoutingWarnings(r, profile(), ctx()))).toEqual(['targets_single_subscription'])
  })

  it('a model without a known connection is neither a subscription nor the same connection as another', () => {
    const legacy = [...models, model('old/a', 'custom', ''), model('old/b', 'custom', '')]
    expect(computeRoutingWarnings(router(['old/a', 'old/b']), profile(), ctx({ models: legacy }))).toEqual([])
    expect(computeRoutingWarnings(router(['old/a']), profile([llm({ routingModelId: 'old/b' })]), ctx({ models: legacy }))).toEqual([])
  })

  describe('suggestions', () => {
    const r = router(['sa/t1', 'sa/t2'])
    const sug = (c: RoutingWarningsContext) => {
      const w = computeRoutingWarnings(r, profile(), c)[0]
      return w && 'suggestedModelIds' in w ? w.suggestedModelIds : undefined
    }

    it('at most three; targets of the router first, then the registry by known price, unknown last, then id', () => {
      const withTargets = router(['sa/t1', 'sa/t2', 'sb/reserve'])
      // sb/reserve is a target of another provider: a suggestion for the shared-subscription warning only.
      const w = computeRoutingWarnings(withTargets, profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['pe/mini'] })]), ctx())
      expect(w[0]).toMatchObject({ suggestedModelIds: ['sb/reserve', 'pd/cheap', 'pd/dear'] })
      expect(sug(ctx())).toEqual(['pe/mini', 'pd/cheap', 'pd/dear'])
    })

    it('unknown price after the known ones, then by id', () => {
      const only = models.filter(m => ['sa/t1', 'sa/t2', 'pd/unpriced', 'sc/web', 'sb/reserve', 'pe/mini'].includes(m.id))
      expect(sug(ctx({ models: only }))).toEqual(['pe/mini', 'pd/unpriced', 'sb/reserve'])
    })

    it('without model:read the registry is not used: only the targets of the router', () => {
      expect(sug(ctx({ registry: false }))).toEqual([])
      const withTargets = router(['sa/t1', 'sa/t2', 'pe/mini'])
      const w = computeRoutingWarnings(withTargets, profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['pd/cheap'] })]), ctx({ registry: false }))
      expect(w[0]).toMatchObject({ suggestedModelIds: ['pe/mini'] })
    })

    it('embedding and decision models are never suggested', () => {
      const all = sug(ctx())!
      expect(all).not.toContain('pd/embed')
      expect(all).not.toContain('pd/decide')
    })

    it('custom is any endpoint: a custom model on another connection is another provider, on the same connection it is not', () => {
      const withCustom = [...models, model('cx/other', 'custom', 'pay-d', { cost: { inputPerMillion: 0.1, outputPerMillion: 0.1 } })]
      const w = computeRoutingWarnings(router(['sa/t1', 'sa/t2']), profile(), ctx({ models: withCustom }))[0] as { suggestedModelIds: string[] }
      expect(w.suggestedModelIds).toContain('cx/other')
      expect(w.suggestedModelIds).not.toContain('sa/main')
    })

    it('nothing from the provider of the model, nothing from the chain', () => {
      const w = computeRoutingWarnings(router(['sa/t1']), profile([llm({ routingModelId: 'sa/main', fallbackModelIds: ['pe/mini'] })]), ctx())
      const s = w.find(x => x.code === 'routing_model_shares_subscription') as { suggestedModelIds: string[] }
      expect(s.suggestedModelIds).not.toContain('pe/mini')
      expect(s.suggestedModelIds.some(id => id.startsWith('sa/'))).toBe(false)
    })
  })
})

describe('quota_throttle_no_effect', () => {
  const throttle = (enabled = true) => ({ type: 'quota-throttle', enabled }) as unknown as RoutingPolicy
  const lastResort = (modelIds: string[], quotaLastResort = true) => router(modelIds, { quotaLastResort })

  it('is raised when the targets have a single quota connection: nothing can take its place', () => {
    const w = computeRoutingWarnings(lastResort(['sa/t1', 'sa/t2', 'pe/mini']), profile([throttle()]), ctx())
    expect(w.filter(x => x.code === 'quota_throttle_no_effect')).toEqual([
      { code: 'quota_throttle_no_effect', providerId: 'custom', connectionId: 'sub-a', targetModelIds: ['sa/t1', 'sa/t2'], suggestedModelIds: [] },
    ])
  })

  it('is absent with two quota connections: the throttle reorders them', () => {
    expect(codes(computeRoutingWarnings(lastResort(['sa/t1', 'sa/t2', 'sb/reserve', 'pe/mini']), profile([throttle()]), ctx()))).not.toContain('quota_throttle_no_effect')
  })

  it('is absent when the policy is off, missing, or quotaLastResort is not on', () => {
    expect(codes(computeRoutingWarnings(lastResort(['sa/t1', 'pe/mini']), profile([throttle(false)]), ctx()))).not.toContain('quota_throttle_no_effect')
    expect(codes(computeRoutingWarnings(lastResort(['sa/t1', 'pe/mini']), profile([]), ctx()))).not.toContain('quota_throttle_no_effect')
    expect(codes(computeRoutingWarnings(lastResort(['sa/t1', 'pe/mini'], false), profile([throttle()]), ctx()))).not.toContain('quota_throttle_no_effect')
    expect(codes(computeRoutingWarnings(router(['sa/t1', 'pe/mini']), profile([throttle()]), ctx()))).not.toContain('quota_throttle_no_effect')
  })

  it('is absent when no target draws on a quota, and ignores an explicit quotaBased false', () => {
    expect(codes(computeRoutingWarnings(lastResort(['pd/cheap', 'pe/mini']), profile([throttle()]), ctx()))).not.toContain('quota_throttle_no_effect')
    expect(codes(computeRoutingWarnings(lastResort(['ff/flat', 'pe/mini']), profile([throttle()]), ctx()))).not.toContain('quota_throttle_no_effect')
  })
})
