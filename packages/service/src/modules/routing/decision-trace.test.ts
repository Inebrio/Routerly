import { describe, it, expect, vi, afterEach } from 'vitest'

// ROUT-995: an abstaining decision policy goes through routeRequest as a policy with no point; the engine ignores it.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(async () => []) }))
vi.mock('../provider/list-effective.js', () => ({ listEffectiveModels: vi.fn() }))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn(async () => {}) }))
vi.mock('../decision/dispatch.js', async (orig) => ({ ...(await orig<object>()), decideSafe: vi.fn() }))
vi.mock('../budget/budget.js', () => ({
  isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), getConnectionQuotaWindows: vi.fn(),
}))

import { routeRequest } from './router.js'
import { listEffectiveModels } from '../provider/list-effective.js'
import { decideSafe, type SafeDecision } from '../decision/dispatch.js'
import { isAllowed, getViolatedLimits } from '../budget/budget.js'
import { readConfig } from '../config/loader.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks() })

const model = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 128_000, ...extra,
})

function router(ids: string[]): RouterConfig {
  return {
    id: 'r995', name: 'r995', tokens: [], members: [], models: ids.map(m => ({ modelId: m })),
    policies: [{ type: 'decision', enabled: true, config: { mode: 'models', model: 'jev' } }],
  } as never
}

async function run(decision: SafeDecision, ids = ['a', 'b', 'c']) {
  vi.mocked(listEffectiveModels).mockResolvedValue([model('jev', { provider: 'typesafe', capabilities: { decision: true } }), ...ids.map(i => model(i))] as never)
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'routers' ? [router(ids)] : []) as never)
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
  vi.mocked(decideSafe).mockResolvedValue(decision)
  const result = await routeRequest({ model: 'auto', messages: [{ role: 'user', content: 'aiutami' }] } as never, router(ids))
  const entry = result.trace.find(t => t.message === 'policy:result:decision')!
  console.log("TRACE", result.trace.map(t => t.message).join(","))
  const abstained = result.trace.find(t => t.message === 'router:abstained')
  return { result, details: entry.details as { routing: { model: string; point?: number }[]; unscored?: { model: string; reason: string }[] }, abstained: abstained?.details }
}

const failed: SafeDecision = { ok: false, error: 'ECONNREFUSED', latencyMs: 3, timedOut: false }

describe('decision abstention in the routing trace (ROUT-995)', () => {
  it('the abstaining policy has no point, every candidate unscored with its reason, and it is listed as abstained', async () => {
    const { result, details, abstained } = await run(failed)
    expect(details.routing).toEqual([])
    expect(details.unscored!.map(u => u.model).sort()).toEqual(['a', 'b', 'c'])
    expect(details.unscored!.every(u => u.reason === 'unavailable')).toBe(true)
    expect(JSON.stringify(abstained)).toContain('decision')
    expect(result.models).toHaveLength(3)
  })
})
