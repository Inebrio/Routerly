import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

afterEach(() => vi.clearAllMocks())

const base = { timestamp: new Date().toISOString(), inputTokens: 1, outputTokens: 0, cost: 0, callType: 'completion', latencyMs: 1, routerId: 'support' }
const usage = [
  { ...base, id: 'ok', modelId: 'm1', outcome: 'success' },
  { ...base, id: 'e429a', modelId: 'm1', outcome: 'error', errorStatus: 429 },
  { ...base, id: 'e429b', modelId: 'm1', outcome: 'error', errorStatus: 429 },
  { ...base, id: 'e400', modelId: 'm2', outcome: 'error', errorStatus: 400 },
  { ...base, id: 'e503', modelId: 'm2', outcome: 'error', errorStatus: 503 },
  // Written before errorStatus existed, or an error that carried no status: unknown, never deduced from the text.
  { ...base, id: 'old', modelId: 'm2', outcome: 'error', errorMessage: 'rate limit 429' },
]
const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:read', 'report:read'] },
  { id: 'noreport', name: 'noreport', permissions: ['router:read'] },
]
const routers = [{ id: 'support', name: 'support', tokens: [] }]

async function get(roleId: string, url: string) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: ['support'] }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? usage : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a.inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })
}
const ids = (body: { records: Array<{ id: string }> }) => body.records.map(r => r.id).sort()

describe('GET /api/usage status filter and errorsByStatus (ROUT-1098)', () => {
  it('filters by one or more statuses and keeps the totals consistent', async () => {
    const body = (await get('lead', '/api/usage?status=429,400')).json()
    expect(ids(body)).toEqual(['e400', 'e429a', 'e429b'])
    expect(body.summary.errorCalls).toBe(3)
    expect(body.byModel.m1.errorsByStatus).toEqual({ '429': 2 })
  })

  it('unknown selects failed calls without a recorded status, and combines with a status', async () => {
    expect(ids((await get('lead', '/api/usage?status=unknown')).json())).toEqual(['old'])
    expect(ids((await get('lead', '/api/usage?status=unknown,503')).json())).toEqual(['e503', 'old'])
  })

  it('byModel.errorsByStatus counts unknown and sums to errors', async () => {
    const m2 = (await get('lead', '/api/usage')).json().byModel.m2
    expect(m2.errorsByStatus).toEqual({ '400': 1, '503': 1, unknown: 1 })
    expect(Object.values(m2.errorsByStatus).reduce((s: number, n) => s + (n as number), 0)).toBe(m2.errors)
  })

  it.each(['abc', '99', '600', '429,x', '4290'])('rejects %s with 400 and fields', async (v) => {
    const res = await get('lead', `/api/usage?status=${v}`)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'status' }] })
  })

  it('a role without report:read gets 403', async () => {
    expect((await get('noreport', '/api/usage?status=429')).statusCode).toBe(403)
  })

  it('the timeline takes the same filter and a record carries its status in the event', async () => {
    const body = (await get('lead', '/api/timeline?status=429')).json()
    const events = body.groups.flatMap((g: { events: Array<{ recordId?: string; errorStatus?: number }> }) => g.events)
    expect(events.map((e: { recordId?: string }) => e.recordId).sort()).toEqual(['e429a', 'e429b'])
    expect(events.every((e: { errorStatus?: number }) => e.errorStatus === 429)).toBe(true)
    expect((await get('lead', '/api/timeline?status=nope')).statusCode).toBe(400)
  })
})
