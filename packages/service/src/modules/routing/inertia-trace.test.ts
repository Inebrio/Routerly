import { describe, it, expect, vi, beforeEach } from 'vitest'

// Integration (ROUT-1201): the real inertia policy through routeRequest, over the real conversation cache.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), getConnectionQuotaWindows: vi.fn(),
}))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { attachConversationTurn, beginConversationTurn, resetConversationCache, settleConversationTurn } from './conversationCache.js'
import type { ModelConfig, RouterConfig, RoutingPolicy } from '@routerly/shared'

const cost = { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 }
// b is half the price of a: `cheapest` alone picks b, so a tie never decides a test.
const model = (id: string): ModelConfig => ({ id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1', cost: id === 'b' ? { ...cost, inputPerMillion: 1.5, outputPerMillion: 7.5 } : cost, contextWindow: 200_000 })
const cheapest: RoutingPolicy = { type: 'cheapest', enabled: true }
const inertia: RoutingPolicy = { type: 'inertia', enabled: true }
const IDS = ['a', 'b']

beforeEach(() => { vi.clearAllMocks(); resetConversationCache() })

async function second(policies: RoutingPolicy[], opts: { cachedOn?: string; ageMs?: number } = {}) {
  const { instances, connections } = splitModelsIntoInstancesConnections(IDS.map(model))
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
  const router: RouterConfig = { id: 'r1201', name: 'r', tokens: [], members: [], models: IDS.map(m => ({ modelId: m })), policies }
  const now = Date.now()
  // First task answered by `cachedOn` (the lower one in the list), with 100k tokens in cache.
  const first = { model: 'auto', messages: [{ role: 'user', content: 'task one' }] }
  const t1 = beginConversationTurn(router.id, undefined, 'conv', first as never, now - (opts.ageMs ?? 60_000))!
  t1.persist = true
  settleConversationTurn(t1, { model: opts.cachedOn ?? 'b', cacheTokens: 100_000, compacted: false }, now - (opts.ageMs ?? 60_000))
  const request = { model: 'auto', messages: [{ role: 'user', content: 'task one' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'task two' }] }
  attachConversationTurn(request, beginConversationTurn(router.id, undefined, 'conv', request as never, now)!)
  return routeRequest(request as never, router, undefined, undefined, undefined, undefined, 'conv')
}

describe('inertia through the router (ROUT-1201)', () => {
  it('enabled on top: the second task stays on the model that holds the cache, and the trace says why', async () => {
    const baseline = await second([cheapest], { cachedOn: 'a' })
    expect(baseline.models[0]!.model).toBe('b')
    const r = await second([inertia, cheapest], { cachedOn: 'a' })
    expect(r.models[0]!.model).toBe('a')
    const d = r.trace.find(t => t.message === 'policy:result:inertia')!.details as { routing: { model: string; point: number; detail: Record<string, unknown> }[] }
    expect(d.routing.find(e => e.model === 'a')!.detail).toMatchObject({ cachedModel: 'a', contextTokens: 100_000, ttlSeconds: 300, strength: 1 })
    expect(d.routing.find(e => e.model === 'b')!.detail).toMatchObject({ switchWorthwhile: false })
  })

  it('after the duration the choice is made again, as without the cache', async () => {
    const r = await second([inertia, cheapest], { cachedOn: 'a', ageMs: 6 * 60_000 })
    expect(r.models[0]!.model).toBe('b')
  })

  it('off by default: a router without inertia routes as before, whatever the cache holds', async () => {
    const withCache = await second([cheapest], { cachedOn: 'a' })
    expect(withCache.models[0]!.model).toBe('b')
    expect(withCache.trace.some(t => t.message === 'policy:result:inertia')).toBe(false)
  })
})
