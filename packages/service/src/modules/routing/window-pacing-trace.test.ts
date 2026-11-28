import { describe, it, expect, vi, afterEach } from 'vitest'

// Integration (ROUT-572): the real window-pacing policy through routeRequest; detail/unscored reach the trace.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), getConnectionQuotaWindows: vi.fn(),
}))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed, getViolatedLimits, getConnectionQuotaWindows } from '../budget/budget.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, RouterConfig, QuotaWindowStatus } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks() })

const model = (id: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 128_000 })
const win = (usedPct: number, extra: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus => ({
  window: 'unified-7d', kind: 'weekly', unit: 'percent', limit: 100, used: usedPct, remaining: 100 - usedPct,
  resetsAt: new Date(Date.now() + 3.5 * 86400_000).toISOString(), readAt: new Date().toISOString(), origin: 'declared', stale: false, ...extra,
})

async function run(windowsOf: (modelId: string) => QuotaWindowStatus[], ids = ['a', 'b', 'c']) {
  const { instances, connections } = splitModelsIntoInstancesConnections(ids.map(model))
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
  const owner = (connectionId: string) => ids[connections.findIndex(c => c.id === connectionId)]!
  vi.mocked(getConnectionQuotaWindows).mockImplementation(async id => windowsOf(owner(id)))
  const router: RouterConfig = { id: 'r572', name: 'r572', tokens: [], members: [], models: ids.map(m => ({ modelId: m })), policies: [{ type: 'window-pacing', enabled: true }] }
  const result = await routeRequest({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as never, router)
  const entry = result.trace.find(t => t.message === 'policy:result:window-pacing')!
  return { result, details: entry.details as { routing: { model: string; point: number; detail?: Record<string, unknown> }[]; unscored?: { model: string; reason: string }[] } }
}

describe('window-pacing in the routing trace (AC3)', () => {
  it('detail (quota_source, stale, window, expected, used) and unscored reach the final trace; under pace first', async () => {
    const { result, details } = await run(m => (m === 'a' ? [win(90)] : m === 'b' ? [win(10, { origin: 'measured', stale: true })] : []))
    expect(details.routing.map(r => r.model).sort()).toEqual(['a', 'b'])
    expect(details.routing.find(r => r.model === 'b')!.detail).toMatchObject({ window: 'unified-7d', quota_source: 'measured', stale: true, used: 0.1 })
    expect(details.routing.find(r => r.model === 'a')!.detail).toMatchObject({ quota_source: 'declared', stale: false })
    expect(details.unscored).toEqual([{ model: 'c', reason: 'no_data' }])
    expect(result.models[0]!.model).toBe('b')
  })
  it('no data anywhere: no routing entries, all unscored, the order is not driven by the policy', async () => {
    const { result, details } = await run(() => [])
    expect(details.routing).toEqual([])
    expect(details.unscored!.map(u => u.model).sort()).toEqual(['a', 'b', 'c'])
    expect(result.models).toHaveLength(3)
  })
})
