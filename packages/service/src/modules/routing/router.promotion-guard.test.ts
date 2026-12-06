import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))
vi.mock('./policies/cheapest.js', () => ({ cheapestPolicy: vi.fn() }))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { cheapestPolicy } from './policies/cheapest.js'
import { rememberToolLoopModel } from './routingMemoryStore.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { resilienceKeys } from '../resilience/keys.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ChatCompletionRequest, ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared'

const price = (id: string, perMillion: number | null, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1',
  ...(perMillion === null ? {} : { cost: { inputPerMillion: perMillion, outputPerMillion: perMillion } }),
  ...extra,
})

const SONNET = price('anthropic/claude-sonnet', 3)
const OPUS = price('anthropic/claude-opus', 15)
const FABLE = price('anthropic/claude-fable', 50)
const HAIKU = price('anthropic/claude-haiku', 1)

let disabled = new Set<string>()
function seed(models: ModelConfig[]): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances.map((i) => (disabled.has(i.id) ? { ...i, status: 'disabled', enabled: false } : i)) as never
    return [] as never
  })
}

const router = (models: ModelConfig[], extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id: 'r1', name: 'R', tokens: [], members: [], models: models.map((m) => ({ modelId: m.id })),
  policies: [{ type: 'cheapest', enabled: true }], inhibitCostlierModels: true, ...extra,
})

const ask = (model: string): ChatCompletionRequest => ({ model, messages: [{ role: 'user', content: 'Hi' }] })
const guardOf = (trace: TraceEntry[]) => trace.find((e) => e.message === 'router:promotion-guard')?.details
const ids = (r: { models: { model: string }[] }) => r.models.map((m) => m.model)
/** Every limit passes except for the models named. */
const exhaust = (...modelIds: string[]) => vi.mocked(isAllowed).mockImplementation(async (m) => !modelIds.includes(m.id))

beforeEach(() => {
  vi.clearAllMocks()
  disabled = new Set()
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
  // The policy prefers the most expensive model: fable, then opus, then the rest.
  vi.mocked(cheapestPolicy).mockImplementation(async ({ candidates }) => ({
    routing: candidates.map((c) => ({ model: c.model.id, point: (c.model.cost?.inputPerMillion ?? 0) / 50 })),
  }))
})

describe('routeRequest: no promotion beyond the requested model (ROUT-1067)', () => {
  it('AC1: asking for sonnet serves sonnet; fable and opus are not even reserves', async () => {
    seed([SONNET, OPUS, FABLE])
    const emitted: TraceEntry[] = []
    const result = await routeRequest(ask(SONNET.id), router([SONNET, OPUS, FABLE]), undefined, (e) => emitted.push(e))
    expect(ids(result)).toEqual([SONNET.id])
    const details = { requested: SONNET.id, matched: [SONNET.id], ceiling: 3, excluded: [{ model: OPUS.id, price: 15 }, { model: FABLE.id, price: 50 }], priceUnknown: [] }
    expect(guardOf(result.trace)).toEqual(details)
    expect(emitted.find((e) => e.message === 'router:promotion-guard')).toMatchObject({ panel: 'router-request', details })
    expect(result.trace[0]!.message).toBe('router:promotion-guard')
  })

  it('AC2: asking for opus keeps the cheaper sonnet and leaves out fable, in policies, ranking and fallback', async () => {
    seed([SONNET, OPUS, FABLE])
    const result = await routeRequest(ask(OPUS.id), router([SONNET, OPUS, FABLE]))
    expect(ids(result)).toEqual([OPUS.id, SONNET.id])
    expect(vi.mocked(cheapestPolicy).mock.calls[0]![0].candidates.map((c) => c.model.id)).toEqual([SONNET.id, OPUS.id])
    expect(result.trace[0]!.message).toBe('router:promotion-guard')
    expect(guardOf(result.trace)!.excluded).toEqual([{ model: FABLE.id, price: 50 }])
  })

  it('keeps a candidate at the same price', async () => {
    const twin = price('other/twin', 3)
    seed([SONNET, twin, OPUS])
    const result = await routeRequest(ask(SONNET.id), router([SONNET, twin, OPUS]))
    expect(ids(result).sort()).toEqual([SONNET.id, twin.id].sort())
  })

  it.each([
    ['absent (the default)', undefined],
    ['false', false],
  ])('AC3: with inhibitCostlierModels %s nothing is capped', async (_name, inhibitCostlierModels) => {
    seed([SONNET, OPUS, FABLE])
    const result = await routeRequest(ask(SONNET.id), router([SONNET, OPUS, FABLE], { inhibitCostlierModels } as Partial<RouterConfig>))
    expect(ids(result)).toEqual([FABLE.id, OPUS.id, SONNET.id])
    expect(guardOf(result.trace)).toBeUndefined()
  })

  it.each(['routerly/ada', 'gpt-unknown', ''])('AC4: no ceiling when the requested model is "%s"', async (model) => {
    seed([SONNET, OPUS, FABLE])
    const result = await routeRequest(ask(model), router([SONNET, OPUS, FABLE]))
    expect(ids(result)).toEqual([FABLE.id, OPUS.id, SONNET.id])
    expect(guardOf(result.trace)).toBeUndefined()
  })

  it.each(['passthrough', 'router'] as const)('applies by kind: %s', async (kind) => {
    seed([SONNET, OPUS])
    const result = await routeRequest(ask(SONNET.id), router([SONNET, OPUS], { kind }))
    expect(ids(result)).toEqual(kind === 'router' ? [SONNET.id] : [OPUS.id, SONNET.id])
  })

  it('AC5: a candidate without a price stays and the trace says it could not be compared', async () => {
    const free = price('local/unpriced', null)
    seed([SONNET, OPUS, free])
    const result = await routeRequest(ask(SONNET.id), router([SONNET, OPUS, free]))
    expect(ids(result).sort()).toEqual([SONNET.id, free.id].sort())
    expect(guardOf(result.trace)).toMatchObject({ ceiling: 3, excluded: [{ model: OPUS.id, price: 15 }], priceUnknown: [free.id] })
  })

  it('a requested model without a price sets no ceiling, and the trace says why', async () => {
    const free = price('local/unpriced', null)
    seed([free, OPUS])
    const result = await routeRequest(ask(free.id), router([free, OPUS]))
    expect(ids(result)).toEqual([OPUS.id, free.id])
    expect(guardOf(result.trace)).toEqual({ requested: free.id, matched: [free.id], ceiling: null, excluded: [], priceUnknown: [free.id] })
  })

  it('a free requested model leaves out every paid one', async () => {
    const free = price('local/free', 0)
    seed([free, HAIKU])
    expect(ids(await routeRequest(ask(free.id), router([free, HAIKU])))).toEqual([free.id])
  })

  it('says nothing when every candidate is within the ceiling', async () => {
    seed([SONNET, HAIKU])
    expect(guardOf((await routeRequest(ask(SONNET.id), router([SONNET, HAIKU]))).trace)).toBeUndefined()
  })

  it.each(['claude-sonnet', 'claude-sonnet-20250929', 'claude-sonnet-2025-09-29'])('recognises the name a client sends without the prefix: %s', async (name) => {
    seed([SONNET, OPUS])
    const result = await routeRequest(ask(name), router([SONNET, OPUS]))
    expect(ids(result)).toEqual([SONNET.id])
    expect(guardOf(result.trace)).toMatchObject({ requested: name, matched: [SONNET.id] })
  })

  it('takes the most expensive of several connections of the requested model as the ceiling', async () => {
    const dear = price('reseller/claude-sonnet', 4)
    const between = price('other/between', 3.5)
    seed([SONNET, dear, between, OPUS])
    const result = await routeRequest(ask('claude-sonnet'), router([SONNET, dear, between, OPUS]))
    expect(ids(result).sort()).toEqual([SONNET.id, dear.id, between.id].sort())
    expect(guardOf(result.trace)).toMatchObject({ ceiling: 4, matched: [SONNET.id, dear.id] })
  })

  it('AC6: the requested model over its limit never promotes: only costlier left is the limit error', async () => {
    seed([SONNET, OPUS, FABLE])
    exhaust(SONNET.id)
    const emitted: TraceEntry[] = []
    await expect(routeRequest(ask(SONNET.id), router([SONNET, OPUS, FABLE]), undefined, (e) => emitted.push(e)))
      .rejects.toThrow('all_models_limits_exceeded: costlier_excluded')
    expect(emitted.map((e) => e.message)).toEqual(['router:promotion-guard', 'router:intake'])
    expect(cheapestPolicy).not.toHaveBeenCalled()
  })

  it('AC6: the requested model over its limit is replaced only by a cheaper one', async () => {
    seed([HAIKU, SONNET, OPUS])
    exhaust(SONNET.id)
    expect(ids(await routeRequest(ask(SONNET.id), router([HAIKU, SONNET, OPUS])))).toEqual([HAIKU.id])
  })

  it('the limit error keeps its plain form when the rule left nobody out', async () => {
    seed([SONNET, HAIKU])
    exhaust(SONNET.id, HAIKU.id)
    await expect(routeRequest(ask(SONNET.id), router([SONNET, HAIKU]))).rejects.toThrow(/^all_models_limits_exceeded$/)
  })

  it('policies that exclude every cheap candidate do not bring a costlier one back', async () => {
    seed([SONNET, HAIKU, OPUS])
    vi.mocked(cheapestPolicy).mockResolvedValue({ routing: [], excludes: [SONNET.id, HAIKU.id] })
    await expect(routeRequest(ask(SONNET.id), router([SONNET, HAIKU, OPUS]))).rejects.toThrow('all_models_excluded_by_policies: costlier_excluded')
  })

  it('a switched-off requested model still sets the ceiling', async () => {
    seed([SONNET, HAIKU, OPUS])
    disabled = new Set([SONNET.id])
    expect(ids(await routeRequest(ask(SONNET.id), router([SONNET, HAIKU, OPUS])))).toEqual([HAIKU.id])
  })

  it('a switched-off requested model with only costlier models left is refused', async () => {
    seed([SONNET, OPUS])
    disabled = new Set([SONNET.id])
    await expect(routeRequest(ask(SONNET.id), router([SONNET, OPUS]))).rejects.toThrow('no_models_available: costlier_excluded')
  })

  it('the requested model in cooldown does not open the way to a costlier one', async () => {
    seed([SONNET, OPUS])
    const store = new InMemoryResilienceStore()
    const lockedOut = vi.spyOn(store, 'isAvailable').mockImplementation((key) => key.id !== resilienceKeys(SONNET).model.id)
    const result = await routeRequest(ask(SONNET.id), router([SONNET, OPUS]), undefined, undefined, undefined, undefined, undefined, store)
    expect(ids(result)).toEqual([SONNET.id])
    lockedOut.mockRestore()
  })

  it('a requested model refused by privacy never promotes', async () => {
    // Neither model declares zero retention: the refusal stays a privacy refusal of the models within the ceiling.
    seed([SONNET, OPUS])
    const emitted: TraceEntry[] = []
    await expect(routeRequest(ask(SONNET.id), router([SONNET, OPUS], { privacyRequirements: { zeroRetention: true } }), undefined, (e) => emitted.push(e)))
      .rejects.toThrow('no_privacy_eligible_models')
    expect(emitted.find((e) => e.message === 'router:privacy')!.details.excluded).toEqual([expect.objectContaining({ model: SONNET.id })])
  })

  it('drops a remembered costlier model of a tool loop', async () => {
    seed([SONNET, HAIKU, OPUS])
    const round: ChatCompletionRequest = {
      model: SONNET.id,
      messages: [
        { role: 'user', content: 'run it' },
        { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 't1', content: 'ok' },
      ] as ChatCompletionRequest['messages'],
    }
    await rememberToolLoopModel('r1', undefined, round, OPUS.id)
    const pool = [SONNET, HAIKU, OPUS]
    // Control: the memory does pin the costlier model where costlier models are allowed.
    const allowed = await routeRequest(round, router(pool, { keepModelInToolLoop: true, inhibitCostlierModels: false }))
    expect(allowed.pinnedModel).toBe(OPUS.id)
    const emitted: TraceEntry[] = []
    const result = await routeRequest(round, router(pool, { keepModelInToolLoop: true }), undefined, (e) => emitted.push(e))
    expect(ids(result)).not.toContain(OPUS.id)
    expect(result.pinnedModel).toBeUndefined()
    expect(emitted.find((e) => e.message === 'router:tool-loop')?.details).toMatchObject({ reason: 'not_eligible', model: OPUS.id })
  })
})
