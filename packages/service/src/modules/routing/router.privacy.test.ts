import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))
vi.mock('./policies/cheapest.js', () => ({ cheapestPolicy: vi.fn() }))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed } from '../budget/budget.js'
import { cheapestPolicy } from './policies/cheapest.js'
import type { PrivacyMetadata, RouterConfig } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
afterEach(() => vi.clearAllMocks())

const fresh = new Date().toISOString().slice(0, 10)
const zero: PrivacyMetadata = { retention: { value: 'zero', source: 'verified', verifiedAt: fresh } }

function world(models: Record<string, PrivacyMetadata | undefined>, profiles: unknown[] = []) {
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return Object.entries(models).map(([id, p]) => ({ id: `c-${id}`, providerId: 'openai', label: id, credentials: {}, enabled: true, ...(p ? { privacy: p } : {}) }))
    if (key === 'instances') return Object.keys(models).map((id) => ({ id, connectionId: `c-${id}`, upstreamModelId: id, cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 0 }))
    if (key === 'profiles') return profiles
    return []
  })
}

const router = (ids: string[], extra: Partial<RouterConfig> = {}): RouterConfig =>
  ({ id: 'r1', name: 'R', tokens: [], members: [], models: ids.map((modelId) => ({ modelId })), policies: [{ type: 'cheapest', enabled: true }], ...extra }) as RouterConfig
const request: any = { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] }

describe('routeRequest privacy pre-filter', () => {
  it('without requirements: every model is scored, no privacy trace (backward compatible)', async () => {
    world({ a: undefined, b: undefined })
    vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(cheapestPolicy).mockResolvedValue({ routing: [{ model: 'a', point: 1 }, { model: 'b', point: 0.5 }] })
    const res = await routeRequest(request, router(['a', 'b']))
    expect(res.models.map((m) => m.model)).toEqual(['a', 'b'])
    expect(res.trace.some((t) => t.message === 'router:privacy')).toBe(false)
  })

  it('drops ineligible models before the policies see them and traces the exclusion', async () => {
    world({ a: zero, b: undefined, c: zero })
    vi.mocked(isAllowed).mockResolvedValue(true)
    vi.mocked(cheapestPolicy).mockResolvedValue({ routing: [{ model: 'a', point: 1 }, { model: 'c', point: 0.5 }] })
    const res = await routeRequest(request, router(['a', 'b', 'c'], { privacyRequirements: { zeroRetention: true } }))
    expect(res.models.map((m) => m.model).sort()).toEqual(['a', 'c'])
    const seen = vi.mocked(cheapestPolicy).mock.calls[0]![0].candidates.map((c) => c.model.id)
    expect(seen).not.toContain('b')
    const entry = res.trace.find((t) => t.message === 'router:privacy')!
    expect(entry.details).toMatchObject({ eligible: ['a', 'c'], excluded: [{ model: 'b', reasons: ['retention_unknown'] }] })
  })

  it('a single eligible model takes the bypass path and still carries the privacy trace', async () => {
    world({ a: zero, b: undefined })
    vi.mocked(isAllowed).mockResolvedValue(true)
    const res = await routeRequest(request, router(['a', 'b'], { privacyRequirements: { zeroRetention: true } }))
    expect(res.models.map((m) => m.model)).toEqual(['a'])
    expect(res.trace[0]!.message).toBe('router:privacy')
  })

  it('throws no_privacy_eligible_models when none qualifies (never silently falls back)', async () => {
    world({ a: undefined, b: undefined })
    await expect(routeRequest(request, router(['a', 'b'], { privacyRequirements: { zeroRetention: true } })))
      .rejects.toThrow(/^no_privacy_eligible_models/)
    expect(cheapestPolicy).not.toHaveBeenCalled()
  })

  it('an expired claim does not qualify', async () => {
    world({ a: { retention: { value: 'zero', source: 'verified', verifiedAt: '2020-01-01' } } })
    await expect(routeRequest(request, router(['a'], { privacyRequirements: { zeroRetention: true } })))
      .rejects.toThrow(/^no_privacy_eligible_models/)
  })

  it('applies the requirements of the bound routing profile', async () => {
    world({ a: undefined }, [{ id: 'p1', kind: 'routing', version: 1, label: 'P', policies: [{ type: 'cheapest', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, baseId: 'auto', privacyRequirements: { zeroRetention: true } }])
    await expect(routeRequest(request, router(['a'], { routingProfileId: 'p1' }))).rejects.toThrow(/^no_privacy_eligible_models/)
  })

  it('applies the extra requirements handed down by an orchestrator', async () => {
    world({ a: undefined })
    await expect(routeRequest(request, router(['a']), undefined, undefined, undefined, undefined, undefined, undefined, { zeroRetention: true }))
      .rejects.toThrow(/^no_privacy_eligible_models/)
  })
})
