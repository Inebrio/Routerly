import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn() }))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { isAllowed } from '../budget/budget.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, ProviderConnection, RouterConfig } from '@routerly/shared'

// ROUT-1058: a router with quotaLastResort demotes the candidates on a quota-based connection
// (subscription provider or declared non-rolling window) after every other candidate. Never removed.
const mockReadConfig = vi.mocked(readConfig)
function mockModels(models: ModelConfig[], overrides: Partial<ProviderConnection>[] = []): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  const patched = connections.map(c => ({ ...c, ...(overrides.find(o => o.id === c.id) ?? {}) }))
  mockReadConfig.mockImplementation(async (key: string) => (key === 'connections' ? patched : key === 'instances' ? instances : []) as never)
}
afterEach(() => { vi.clearAllMocks() })

const mk = (id: string, provider: string): ModelConfig => ({ id, name: id, provider, endpoint: 'https://x/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 } } as ModelConfig)
const CLAUDE = mk('claude', 'anthropic-oauth')
const DEEPSEEK = mk('deepseek', 'custom')
const OLLAMA = mk('ollama', 'ollama')
const router = (ids: string[], extra: Partial<RouterConfig> = {}, policies: any[] = []): RouterConfig =>
  ({ id: 'r', name: 'R', tokens: [], members: [], models: ids.map(modelId => ({ modelId })), policies, ...extra } as RouterConfig)
const request: any = { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] }

describe('quotaLastResort (ROUT-1058)', () => {
  it('a healthy Claude subscription is not served first when DeepSeek and Ollama are available', async () => {
    mockModels([CLAUDE, DEEPSEEK, OLLAMA]); vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    const r = await routeRequest(request, router(['claude', 'deepseek', 'ollama'], { quotaLastResort: true }), undefined, emit)
    expect(r.models.map(m => m.model)).toEqual(expect.arrayContaining(['claude', 'deepseek', 'ollama']))
    expect(r.models.at(-1)!.model).toBe('claude')
    const demoted = emit.mock.calls.map(c => c[0]).find(e => e.message === 'router:quota-model')!
    expect(demoted.details).toEqual({ phase: 'demoted', models: [{ model: 'claude', connection: 'claude', reason: 'quota-last-resort' }] })
    expect(emit.mock.calls.map(c => c[0].message)).toContain('router:demotes')
  })

  it('the lanes reorder candidates by weight: the demoted model must still sort last', async () => {
    mockModels([CLAUDE, DEEPSEEK, OLLAMA]); vi.mocked(isAllowed).mockResolvedValue(true)
    const r = await routeRequest(request, router(['claude', 'deepseek', 'ollama'], { quotaLastResort: true }))
    const byWeight = [...r.models].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0)).map(m => m.model)
    expect(byWeight.at(-1)).toBe('claude')
    expect(byWeight[0]).not.toBe('claude')
  })

  it('without the switch (absent = off) nothing is demoted and no quota event is traced', async () => {
    mockModels([CLAUDE, DEEPSEEK, OLLAMA]); vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    const r = await routeRequest(request, router(['claude', 'deepseek', 'ollama']), undefined, emit)
    expect(r.models).toHaveLength(3)
    expect(emit.mock.calls.map(c => c[0].message)).not.toContain('router:quota-model')
    expect(emit.mock.calls.map(c => c[0].message)).not.toContain('router:demotes')
  })

  it('the switch explicitly false behaves like absent', async () => {
    mockModels([CLAUDE, DEEPSEEK]); vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    await routeRequest(request, router(['claude', 'deepseek'], { quotaLastResort: false }), undefined, emit)
    expect(emit.mock.calls.map(c => c[0].message)).not.toContain('router:quota-model')
  })

  it('a quota model is served when it is the only one left, and the choice is traced', async () => {
    mockModels([CLAUDE]); vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    const r = await routeRequest(request, router(['claude'], { quotaLastResort: true }), undefined, emit)
    expect(r.models.map(m => m.model)).toEqual(['claude'])
    const chosen = r.trace.find(t => t.message === 'router:quota-model')!
    expect(chosen.details).toEqual({ phase: 'chosen', models: [{ model: 'claude', connection: 'claude', reason: 'only-quota-models' }] })
    // A lone candidate is a bypass: nothing to demote, the served quota model is traced once.
    expect(emit.mock.calls.map(c => c[0]).filter(e => e.message === 'router:quota-model').map(e => e.details.phase)).toEqual(['chosen'])
  })

  it('a non-subscription connection with a declared non-rolling window counts as quota-based', async () => {
    mockModels([DEEPSEEK, OLLAMA], [{ id: 'conn-deepseek', quota: { declared: [{ window: 'unified-7d', unit: 'percent', used: 10, declaredAt: '2026-12-01T00:00:00Z' }] } } as Partial<ProviderConnection>])
    vi.mocked(isAllowed).mockResolvedValue(true)
    const r = await routeRequest(request, router(['deepseek', 'ollama'], { quotaLastResort: true }))
    expect(r.models.at(-1)!.model).toBe('deepseek')
  })

  it('a rate-limit window alone does not make a connection quota-based', async () => {
    mockModels([DEEPSEEK, OLLAMA], [{ id: 'conn-deepseek', quota: { declared: [{ window: 'requests', unit: 'units', used: 10, limit: 100, declaredAt: '2026-12-01T00:00:00Z' }] } } as Partial<ProviderConnection>])
    vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    await routeRequest(request, router(['deepseek', 'ollama'], { quotaLastResort: true }), undefined, emit)
    expect(emit.mock.calls.map(c => c[0].message)).not.toContain('router:quota-model')
  })

  it('quotaBased false excludes a subscription connection from the demotion', async () => {
    mockModels([CLAUDE, DEEPSEEK], [{ id: 'conn-claude', quotaBased: false }])
    vi.mocked(isAllowed).mockResolvedValue(true)
    const emit = vi.fn()
    await routeRequest(request, router(['claude', 'deepseek'], { quotaLastResort: true }), undefined, emit)
    expect(emit.mock.calls.map(c => c[0].message)).not.toContain('router:quota-model')
  })

  it('an explicitly requested model is served even when it is quota-based (model-preference required)', async () => {
    mockModels([CLAUDE, DEEPSEEK, OLLAMA]); vi.mocked(isAllowed).mockResolvedValue(true)
    const r = await routeRequest(
      { ...request, model: 'claude' },
      router(['claude', 'deepseek', 'ollama'], { quotaLastResort: true }, [{ type: 'model-preference', enabled: true, config: { required: true } }]),
    )
    expect(r.models.map(m => m.model)).toEqual(['claude'])
  })
})
