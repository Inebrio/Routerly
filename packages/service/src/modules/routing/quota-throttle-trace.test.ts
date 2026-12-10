import { describe, it, expect, vi, beforeEach } from 'vitest'

// Integration (ROUT-1373): the real quota-throttle policy through routeRequest, with the real quota source chain.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../budget/budget.js')>()),
  isAllowed: vi.fn(async () => true), getViolatedLimits: vi.fn(async () => []), getLimitUsageSnapshot: vi.fn(async () => []),
}))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { clearProviderQuota, recordProviderRead } from '../budget/provider-quota.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig, RoutingPolicy } from '@routerly/shared'

const model = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 128_000 })

// Nobody votes here, so the engine picks at random among equals: pinned to the first of the list.
beforeEach(() => { clearProviderQuota(); vi.spyOn(Math, 'random').mockReturnValue(0) })

/** Models in list order, each with its own provider account at `used[id]` percent of the week. */
async function run(used: Record<string, number>, policies: RoutingPolicy[] = [{ type: 'quota-throttle', enabled: true }], traceId = 'trace-1') {
  const ids = Object.keys(used)
  const { instances, connections } = splitModelsIntoInstancesConnections(ids.map(model))
  const withQuota = connections.map(c => ({ ...c, quota: { provider: { enabled: true, maxAgeSec: 600 } } }))
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? withQuota : key === 'instances' ? instances : []) as never)
  ids.forEach((id, i) => recordProviderRead(connections[i]!.id, [{ window: 'unified-7d', unit: 'percent', limit: 100, used: used[id]!, resetsAt: new Date(Date.now() + 3.5 * 86400_000).toISOString() }]))
  const router: RouterConfig = { id: 'r1373', name: 'r1373', tokens: [], members: [], models: ids.map(m => ({ modelId: m })), policies }
  const result = await routeRequest({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as never, router, undefined, undefined, undefined, traceId)
  const entry = result.trace.find(t => t.message === 'policy:result:quota-throttle')?.details as
    { routing: unknown[]; unscored?: { model: string; reason: string; detail?: Record<string, unknown> }[] } | undefined
  return { result, entry, order: result.models.map(m => m.model) }
}

describe('quota-throttle through the router', () => {
  it('the throttled model goes last, is not excluded, and the numbers reach the trace', async () => {
    const { entry, order } = await run({ a: 99, b: 20, c: 30 })
    expect(order).toEqual(['b', 'c', 'a'])
    expect(entry!.routing).toEqual([])
    expect(entry!.unscored!.find(u => u.model === 'a')).toMatchObject({ reason: 'throttled', detail: { window: 'unified-7d', used: 99, cap: 100, grant: 0, admitted: false, quota_source: 'provider', stale: false } })
    expect(entry!.unscored!.find(u => u.model === 'b')).toMatchObject({ reason: 'within_pace', detail: { grant: 1, admitted: true } })
  })

  it('every model closed: the request is still served, in the list order', async () => {
    const { order } = await run({ a: 99, b: 100 })
    expect(order).toEqual(['a', 'b'])
  })

  it('a router without the policy is unchanged', async () => {
    for (const policies of [[], [{ type: 'quota-throttle', enabled: false }]] as RoutingPolicy[][]) {
      const { order, entry, result } = await run({ a: 99, b: 20, c: 30 }, policies)
      expect(order).toEqual(['a', 'b', 'c'])
      expect(entry).toBeUndefined()
      expect(result.trace.some(t => t.message === 'router:demotes')).toBe(false)
    }
  })
})
