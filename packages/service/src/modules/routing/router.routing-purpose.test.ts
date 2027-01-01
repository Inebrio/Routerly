import { describe, it, expect, vi, afterEach } from 'vitest'

// ROUT-1000: one client request can make several routing calls at once, some to the same model.
// Each must be one call per purpose, carry that purpose and name the model really called.
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../budget/budget.js', async (orig) => ({ ...(await orig<object>()), isAllowed: vi.fn(async () => true), isAllowedForRoutingModel: vi.fn(async () => true), getViolatedLimits: vi.fn(async () => []), getLimitUsageSnapshot: vi.fn(async () => []), checkBudget: vi.fn(async () => undefined) }))
vi.mock('../reverse-proxy/execute.js', async (orig) => ({ ...(await orig<object>()), llmChat: vi.fn() }))
vi.mock('../decision/dispatch.js', async (orig) => ({ ...(await orig<object>()), decideSafe: vi.fn() }))
vi.mock('../usage/tracker.js', async (orig) => ({ ...(await orig<object>()), trackUsage: vi.fn(async () => undefined) }))

import { routeRequest } from './router.js'
import { readConfig } from '../config/loader.js'
import { llmChat, type LLMCallContext } from '../reverse-proxy/execute.js'
import { decideSafe } from '../decision/dispatch.js'
import { trackUsage } from '../usage/tracker.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { CallConfig, ModelConfig, RouterConfig, TraceEntry } from '@routerly/shared'

const model = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://example.test/v1', cost: { inputPerMillion: 1, outputPerMillion: 3 }, ...extra,
})
const M = model('deepseek/flash')
const H = model('anthropic/haiku')
const D = model('typesafe/jev', { provider: 'typesafe', capabilities: { decision: true } } as Partial<ModelConfig>)
const A = model('openai/a')
const B = model('openai/b')

function world(r: RouterConfig): RouterConfig {
  const { instances, connections } = splitModelsIntoInstancesConnections([M, H, D, A, B])
  vi.mocked(readConfig).mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    if (key === 'routers') return [r] as never
    return [] as never
  })
  return r
}

const router = (callConfig: CallConfig): RouterConfig => ({
  id: 'r1', name: 'Development', tokens: [], members: [],
  models: [{ modelId: A.id }, { modelId: B.id }],
  routingModelId: M.id,
  policies: [{ type: 'llm', enabled: true, config: {} }],
  callConfig,
}) as RouterConfig

const tiers = { low: { effort: 'low' }, medium: {}, high: { effort: 'high' } } as CallConfig['tiers']
const request: any = { model: 'auto', messages: [{ role: 'user', content: 'Write a haiku about routers' }] }

/** What llmChat would emit: its own `model:request`, from the context it was handed. */
function fakeChat(fail: boolean): void {
  vi.mocked(llmChat).mockImplementation(async (req: any, m: ModelConfig, ctx: LLMCallContext) => {
    ctx.emit?.({ panel: 'router-request', message: 'model:request', details: { model: m.id, callType: ctx.callType, ...(req.max_tokens != null ? { maxTokens: req.max_tokens } : {}), ...(ctx.purpose ? { purpose: ctx.purpose } : {}) } })
    if (fail) throw new Error('429 rate limited')
    const content = ctx.purpose === 'call-config' ? '{"tier":"low"}' : JSON.stringify({ routing: [{ model: A.id, point: 0.9 }, { model: B.id, point: 0.1 }] })
    return { choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } as never
  })
}
const decisionOk = { ok: true, result: { answers: { complexity: { type: 'choice', choice: 'low' } }, inputTokens: 420, outputTokens: 40, latencyMs: 30 } }

afterEach(() => { vi.clearAllMocks() })

describe('routing calls of one request: one per purpose, on the model called (ROUT-1000)', () => {
  it('call-config llm + decision and routing llm on the same model: two calls to it, one per purpose, and one decision call', async () => {
    fakeChat(false)
    vi.mocked(decideSafe).mockResolvedValue(decisionOk as never)
    const emitted: TraceEntry[] = []
    const r = world(router({ enabled: true, tiers, policies: [{ type: 'llm', enabled: true, config: { model: M.id } }, { type: 'decision', enabled: true, config: { model: D.id } }] }))
    await routeRequest(request, r, undefined, e => emitted.push(e), undefined, 'trace-1')

    const calls = vi.mocked(llmChat).mock.calls.map(([req, m, ctx]) => ({ model: m.id, purpose: ctx.purpose, callType: ctx.callType, maxTokens: (req as any).max_tokens }))
    expect(calls).toHaveLength(2)
    expect(calls).toEqual(expect.arrayContaining([
      { model: M.id, purpose: 'call-config', callType: 'routing', maxTokens: 2040 },
      { model: M.id, purpose: 'llm', callType: 'routing', maxTokens: undefined },
    ]))
    const requests = emitted.filter(e => e.message === 'model:request').map(e => e.details)
    expect(requests).toEqual(expect.arrayContaining([
      { model: M.id, callType: 'routing', maxTokens: 2040, purpose: 'call-config' },
      { model: M.id, callType: 'routing', purpose: 'llm' },
    ]))
    expect(vi.mocked(decideSafe)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(decideSafe).mock.calls[0]![0].id).toBe(D.id)
    const decisions = emitted.filter(e => e.message === 'decision:ok')
    expect(decisions.map(e => e.details)).toEqual([expect.objectContaining({ model: D.id, outputTokens: 40, purpose: 'call-config' })])
    await vi.waitFor(() => expect(vi.mocked(trackUsage)).toHaveBeenCalled())
    // The decision call's usage record: routing, on the decision model, with its purpose (the llm calls are recorded by llmChat).
    expect(vi.mocked(trackUsage).mock.calls.map(([p]) => ({ model: p.model?.id, callType: p.callType, purpose: p.purpose }))).toEqual([{ model: D.id, callType: 'routing', purpose: 'call-config' }])
  })

  it('the shared model answers 429: each purpose tries it once, no call is repeated', async () => {
    fakeChat(true)
    vi.mocked(decideSafe).mockResolvedValue(decisionOk as never)
    const emitted: TraceEntry[] = []
    const r = world(router({ enabled: true, tiers, policies: [{ type: 'llm', enabled: true, config: { model: M.id } }] }))
    const res = await routeRequest(request, r, undefined, e => emitted.push(e), undefined, 'trace-2')
    const purposes = vi.mocked(llmChat).mock.calls.map(([, m, ctx]) => `${m.id} ${ctx.purpose}`).sort()
    expect(purposes).toEqual([`${M.id} call-config`, `${M.id} llm`])
    expect(res.models.map(m => m.model).sort()).toEqual([A.id, B.id])
  })

  it('Development as configured today (decision on, llm off on another model): one routing call to the routing model, none to the disabled policy model', async () => {
    fakeChat(false)
    vi.mocked(decideSafe).mockResolvedValue(decisionOk as never)
    const emitted: TraceEntry[] = []
    const r = world(router({ enabled: true, tiers, policies: [{ type: 'decision', enabled: true, config: { model: D.id } }, { type: 'llm', enabled: false, config: { model: H.id } }] }))
    await routeRequest(request, r, undefined, e => emitted.push(e), undefined, 'trace-3')
    expect(vi.mocked(llmChat).mock.calls.map(([, m, ctx]) => `${m.id} ${ctx.purpose}`)).toEqual([`${M.id} llm`])
    expect(emitted.filter(e => e.message === 'model:request').map(e => e.details?.maxTokens)).toEqual([undefined])
    expect(emitted.filter(e => e.message === 'decision:ok').map(e => [e.details?.model, e.details?.purpose])).toEqual([[D.id, 'call-config']])
  })
})
