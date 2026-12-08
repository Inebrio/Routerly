import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { aggregate } from '../observability/metrics-snapshot.js'

afterEach(() => vi.clearAllMocks())

const base = { timestamp: new Date().toISOString(), outputTokens: 5, cost: 1, outcome: 'success', callType: 'completion', latencyMs: 1, inputTokens: 100 }
const usage = [
  { ...base, id: 'mine', routerId: 'support', modelId: 'claude', traceId: 't1', trace: [{ panel: 'request', message: 'request:received', details: { messageCount: 2, toolCount: 0 }, content: { prompt: 'SECRET-PROMPT' } }] },
  { ...base, id: 'mine-routing', routerId: 'support', modelId: 'small', traceId: 't1', callType: 'routing', purpose: 'llm' },
  { ...base, id: 'old', routerId: 'support', modelId: 'claude' },
  { ...base, id: 'hidden', routerId: 'research', modelId: 'claude' },
  { ...base, id: 'exp-call', routerId: 'support', modelId: 'claude', tokenId: 'tok-e1', experimentId: 'e1', experimentVariantId: 'v-a', experimentPick: 'sticky_first_draw', trace: [{ panel: 'router-response', message: 'router:recap', details: { policies: [], final: [], tie: { count: 2, models: ['claude', 'small'] } } }] },
  { ...base, id: 'exp-hidden', routerId: 'research', modelId: 'claude', experimentId: 'e1', experimentVariantId: 'v-b' },
]
const experiments = [{ id: 'e1', name: 'Prompt A vs B', rotation: 'sticky', createdAt: base.timestamp, variants: [{ id: 'v-a', routerId: 'support' }, { id: 'v-b', routerId: 'research' }], tokens: [{ id: 'tok-e1', token: 't', createdAt: base.timestamp }] }]
const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:read', 'report:read'] },
  { id: 'noreport', name: 'noreport', permissions: ['router:read'] },
]
const routers = [{ id: 'support', name: 'support', tokens: [] }, { id: 'research', name: 'research', tokens: [] }]

async function app(roleId: string) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: ['support'] }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? usage : t === 'experiments' ? experiments : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const get = async (roleId: string, url: string) => (await app(roleId)).inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })

describe('GET /api/usage/:id summary (ROUT-1103)', () => {
  it('adds the summary computed by the service, with the routing calls of the same trace', async () => {
    const body = (await get('lead', '/api/usage/mine')).json()
    expect(body.id).toBe('mine')
    expect(body.summary).toMatchObject({ recordId: 'mine', callType: 'completion', request: { messages: 2, tools: 0 }, decision: { servedModel: 'claude' } })
    expect(body.summary.cost.routing.calls.map((c: { recordId: string }) => c.recordId)).toEqual(['mine-routing'])
  })

  it('also by trace id, and a record without trace gets a summary with unknown values', async () => {
    expect((await get('lead', '/api/usage/t1')).json().summary.recordId).toBe('mine')
    expect((await get('lead', '/api/usage/old')).json().summary.decision).toMatchObject({ changed: 'unknown', reason: 'not_recorded' })
  })

  it('the summary has no prompt text, even for a viewer who could read the trace', async () => {
    expect(JSON.stringify((await get('lead', '/api/usage/mine')).json().summary)).not.toContain('SECRET-PROMPT')
  })

  it('a viewer reads the summary with total latency, speed and its reason, and the request total (ROUT-1297)', async () => {
    const res = await get('viewer', '/api/usage/mine')
    expect(res.statusCode).toBe(200)
    const { response, cost, request } = res.json().summary
    expect(response).toMatchObject({ totalMs: null, totalUnavailable: 'no_trace', tokensPerSec: null, tokensPerSecUnavailable: 'not_measured' })
    expect(request.estimate).toHaveProperty('partial', null)
    expect(cost).toMatchObject({ requestTotalUsd: 2, requestTotalExcludes: [], requestTotalCalls: 2 })
  })

  it('403 without report:read, 404 for a router that is not assigned', async () => {
    expect((await get('noreport', '/api/usage/mine')).statusCode).toBe(403)
    expect(JSON.stringify((await get('noreport', '/api/usage/mine')).json())).not.toMatch(/totalMs|tokensPerSec|requestTotalUsd/)
    expect((await get('lead', '/api/usage/hidden')).statusCode).toBe(404)
  })
})

describe('GET /api/usage/:id summary.experiment (ROUT-1304)', () => {
  it('with experiments:read (viewer): ids, names, the variant router and the pick; the reason is the router own', async () => {
    const res = await get('viewer', '/api/usage/exp-call')
    expect(res.statusCode).toBe(200)
    const { experiment, decision } = res.json().summary
    expect(experiment).toEqual({ id: 'e1', name: 'Prompt A vs B', variantId: 'v-a', variantName: 'support', routerId: 'support', pick: 'sticky_first_draw' })
    expect(decision.reason).toBe('tie')
    expect(decision).not.toHaveProperty('experimentId')
  })

  it('with report:read only: the block without names', async () => {
    expect((await get('lead', '/api/usage/exp-call')).json().summary.experiment).toEqual({ id: 'e1', variantId: 'v-a', routerId: 'support', pick: 'sticky_first_draw' })
  })

  it('403 without report:read; a user limited to some routers does not reach the experiment calls of the others', async () => {
    expect((await get('noreport', '/api/usage/exp-call')).statusCode).toBe(403)
    expect((await get('lead', '/api/usage/exp-hidden')).statusCode).toBe(404)
  })
})
