import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

// ROUT-1338: the calls included in a subscription in the usage reads, over records marked by withBilling.
afterEach(() => vi.clearAllMocks())

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
const base = { outcome: 'success', callType: 'completion', outputTokens: 10, inputTokens: 100, latencyMs: 100, routerId: 'support' }
const usage = [
  // Copilot has no price: no cost and no price fields, the model was resolved.
  { ...base, id: 'cp1', timestamp: at(10), modelId: 'copilot', modelResolved: true, sessionId: 'S1', traceId: 'tr1' },
  { ...base, id: 'cp2', timestamp: at(11), modelId: 'copilot', modelResolved: true, outcome: 'error', inputTokens: 0, outputTokens: 0, sessionId: 'S2' },
  // A 0.6.2 record of an oauth model: priced at 0, no `billing` field.
  { ...base, id: 'old', timestamp: at(12), modelId: 'claude-sub', cost: 0, priceInput: 0, priceOutput: 0, sessionId: 'S1' },
  // An oauth model that has a price: not a subscription call.
  { ...base, id: 'oa', timestamp: at(13), modelId: 'claude-paid', cost: 0.4, priceInput: 3, priceOutput: 15, sessionId: 'S3' },
  // A free local model at 0: not a subscription call.
  { ...base, id: 'free', timestamp: at(14), modelId: 'local', cost: 0, priceInput: 0, priceOutput: 0, sessionId: 'S3' },
  { ...base, id: 'gpt1', timestamp: at(15), modelId: 'gpt', cost: 1, priceInput: 1, priceOutput: 1, sessionId: 'S2' },
  // A call with no price at all on a pay-per-use model.
  { ...base, id: 'np', timestamp: at(16), modelId: 'gpt', modelResolved: true, sessionId: 'S2' },
  { ...base, id: 'rt', timestamp: at(17), modelId: 'copilot', modelResolved: true, callType: 'routing' },
  { ...base, id: 'other', timestamp: at(18), routerId: 'research', modelId: 'copilot', modelResolved: true },
]
const connections = [
  { id: 'c-cp', providerId: 'github-copilot' }, { id: 'c-oauth', providerId: 'anthropic-oauth' },
  { id: 'c-oll', providerId: 'ollama' }, { id: 'c-oai', providerId: 'openai' },
]
const instances = [
  { id: 'copilot', connectionId: 'c-cp' }, { id: 'claude-sub', connectionId: 'c-oauth' }, { id: 'claude-paid', connectionId: 'c-oauth' },
  { id: 'local', connectionId: 'c-oll' }, { id: 'gpt', connectionId: 'c-oai' },
]
const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:read', 'report:read'] },
  { id: 'noreport', name: 'noreport', permissions: ['router:read'] },
]
const routers = [{ id: 'support', name: 'Support', tokens: [] }, { id: 'research', name: 'research', tokens: [] }]

async function get(roleId: string, url: string, records: unknown[] = usage) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: ['support'] }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? records
      : t === 'instances' ? instances : t === 'connections' ? connections : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a.inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })
}

describe('subscription calls in the usage reads (ROUT-1338)', () => {
  it('GET /api/usage: mixed totals, the unpriced call stays unpriced, byModel and per-type fields', async () => {
    const body = (await get('lead', '/api/usage?period=all')).json()
    // Copilot answered (cp1), the 0.6.2 record counts; a failed Copilot call and the routing call of Copilot are not counted as answers/completions.
    expect(body.summary).toMatchObject({ subscriptionCalls: 3, subscriptionOnly: false, totalCost: 1.4, unpricedCalls: 1, unknownCostCalls: 1 })
    // The one unknown-cost call is a completion (RLY-777): the per-type counts say where it is.
    expect(body.summary).toMatchObject({ completionUnknownCostCalls: 1, routingUnknownCostCalls: 0, guardrailUnknownCostCalls: 0 })
    expect(body.summary).toMatchObject({
      completionSubscriptionCalls: 2, completionSubscriptionOnly: false,
      routingSubscriptionCalls: 1, routingSubscriptionOnly: true,
      guardrailSubscriptionCalls: 0, guardrailSubscriptionOnly: false,
    })
    // Failed Copilot call: the model's cost is the known 0 of its answered call, never null; it is not counted twice.
    expect(body.byModel.copilot).toMatchObject({ calls: 3, subscriptionCalls: 2, subscriptionOnly: true, cost: 0 })
    expect(body.byModel['claude-sub']).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true, cost: 0 })
    expect(body.byModel['claude-paid']).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, cost: 0.4 })
    expect(body.byModel.local).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, cost: 0 })
    expect(body.byModel.gpt).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, cost: 1, unpricedCalls: 1, unknownCostCalls: 1 })
  })

  it('GET /api/usage: only subscription calls, no price missing; an empty window is not subscriptionOnly', async () => {
    const only = (await get('lead', '/api/usage?period=all&modelIds=copilot,claude-sub')).json()
    expect(only.summary).toMatchObject({ subscriptionCalls: 3, subscriptionOnly: true, totalCost: 0, unpricedCalls: 0 })
    const failedOnly = (await get('lead', '/api/usage?period=all&modelIds=copilot&outcome=error')).json()
    // A failed call of a subscription model is no subscription call (no successful call at all).
    expect(failedOnly.summary).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
    const empty = (await get('lead', '/api/usage?period=all&modelIds=nothing')).json()
    expect(empty.summary).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
  })

  it('GET /api/usage/aggregate: totals and rows, delta without subscriptionOnly', async () => {
    const body = (await get('lead', '/api/usage/aggregate?groupBy=model&period=all')).json()
    const usageBody = (await get('lead', '/api/usage?period=all')).json()
    expect(body.totals).toMatchObject({ subscriptionCalls: usageBody.summary.subscriptionCalls, subscriptionOnly: false, cost: 1.4, unpricedCalls: 1 })
    const row = (k: string) => body.rows.find((r: { key: string }) => r.key === k)
    expect(row('copilot')).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: true, cost: 0, unpricedCalls: 0 })
    expect(row('claude-sub')).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true })
    expect(row('claude-paid')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
    expect(row('local')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
    expect(row('gpt')).toMatchObject({ unpricedCalls: 1 })
    const compared = (await get('lead', '/api/usage/aggregate?groupBy=model&period=custom&from=2020-01-01T00:00:00Z&compareFrom=2019-01-01T00:00:00Z&compareTo=2019-12-31T00:00:00Z')).json()
    expect(compared.totals.delta.subscriptionCalls).toBe(3)
    expect(compared.totals.delta).not.toHaveProperty('subscriptionOnly')
    expect((await get('lead', '/api/usage/aggregate?groupBy=model&period=all&modelIds=nothing')).json().totals).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
  })

  it('GET /api/timeline: totals, groups and events', async () => {
    const body = (await get('lead', '/api/timeline?period=all')).json()
    expect(body.totals).toMatchObject({ subscriptionCalls: 3, subscriptionOnly: false, cost: 1.4, unpricedCalls: 1 })
    const group = (id: string) => body.groups.find((g: { id: string }) => g.id === id)
    expect(group('tr1')).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true, cost: 0 })
    expect(group('tr1').events[0].billing).toBe('subscription')
    expect(group('cp2')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
    expect(group('cp2').events[0].billing).toBe('subscription')
    expect(group('oa')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, cost: 0.4 })
    expect(group('oa').events[0].billing).toBeUndefined()
    const detail = (await get('lead', '/api/timeline/tr1')).json()
    expect(detail).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true })
    expect(detail.summary).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true, unpricedCalls: 0 })
  })

  it('GET /api/sessions: per session over the successful calls', async () => {
    const { sessions } = (await get('lead', '/api/sessions')).json()
    const s = (id: string) => sessions.find((x: { sessionId: string }) => x.sessionId === id)
    expect(s('S1')).toMatchObject({ requests: 2, subscriptionCalls: 2, subscriptionOnly: true, totalCost: 0 })
    expect(s('S2')).toMatchObject({ requests: 3, subscriptionCalls: 0, subscriptionOnly: false })
    expect(s('S3')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, totalCost: 0.4 })
    // S2: gpt1 at 1 and the call with no price (np), which is counted apart (RLY-777).
    expect(s('S2')).toMatchObject({ totalCost: 1, unpricedCalls: 1 })
  })

  it('GET /api/leaderboard: per model over the successful calls, the ranking is the same', async () => {
    const rows = (await get('lead', '/api/leaderboard?period=all')).json() as Array<{ modelId: string; subscriptionCalls: number; subscriptionOnly: boolean; totalCost: number; avgCostPer1kTokens: number | null }>
    const row = (id: string) => rows.find(r => r.modelId === id)!
    expect(row('copilot')).toMatchObject({ subscriptionCalls: 2, subscriptionOnly: true, totalCost: 0 })
    expect(row('claude-sub')).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true })
    expect(row('claude-paid')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false, totalCost: 0.4 })
    expect(row('local')).toMatchObject({ subscriptionCalls: 0, subscriptionOnly: false })
    // gpt: the priced call (110 tokens) is the only measured one; the unpriced call is counted apart (RLY-777).
    expect(row('gpt')).toMatchObject({ unpricedCalls: 1, totalCost: 1 })
    expect(row('gpt').avgCostPer1kTokens).toBeCloseTo(9.0909, 3)
    // Ranked by cost per 1k tokens over the success rate, as before: the subscription fields do not enter it.
    expect(rows.map(r => r.modelId)).toEqual(['copilot', 'claude-sub', 'local', 'claude-paid', 'gpt'])
  })

  it('a record with no billing field, read as a subscription call, leaves usage.ndjson alone: the reads work on copies', async () => {
    const before = JSON.stringify(usage)
    await get('lead', '/api/usage?period=all')
    await get('lead', '/api/timeline?period=all')
    expect(JSON.stringify(usage)).toBe(before)
  })

  it.each(['/api/usage?period=all', '/api/usage/aggregate?groupBy=model&period=all', '/api/timeline?period=all', '/api/sessions', '/api/leaderboard?period=all'])(
    '%s: 403 for a role without report:read',
    async (url) => {
      expect((await get('noreport', url)).statusCode).toBe(403)
      expect((await get('lead', url)).statusCode).toBe(200)
    },
  )
})
