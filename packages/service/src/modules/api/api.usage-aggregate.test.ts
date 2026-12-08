import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

afterEach(() => vi.clearAllMocks())

const H = 3_600_000
const at = (hoursAgo: number) => new Date(Math.floor(Date.now() / H) * H - hoursAgo * H + 60_000).toISOString()
const base = { outcome: 'success', callType: 'completion', outputTokens: 10, inputTokens: 100, cost: 1, latencyMs: 100 }
const usage = [
  { ...base, id: '1', timestamp: at(1), routerId: 'support', modelId: 'claude', tokenId: 't1', latencyMs: 100, experimentId: 'e1', experimentVariantId: 'v1' },
  { ...base, id: '2', timestamp: at(1), routerId: 'support', modelId: 'claude', tokenId: 't2', latencyMs: 300, cachedInputTokens: 40 },
  { ...base, id: '3', timestamp: at(2), routerId: 'support', modelId: 'gpt', tokenId: 't3', cost: null },
  { ...base, id: '4', timestamp: at(2), routerId: 'support', modelId: 'gpt', outcome: 'error', cost: null, inputTokens: 0, outputTokens: 0, tokensUnknown: true },
  { ...base, id: '5', timestamp: at(30), routerId: 'support', modelId: 'claude', tokenId: 't1', cost: 5 },
  { ...base, id: 'x', timestamp: at(1), routerId: 'research', modelId: 'claude', tokenId: 't9' },
]
const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:read', 'report:read'] },
  { id: 'noreport', name: 'noreport', permissions: ['router:read'] },
]
const routers = [{ id: 'support', name: 'Support', tokens: [] }, { id: 'research', name: 'research', tokens: [] }]
const experiments = [{ id: 'e1', name: 'E1', tokens: [{ id: 'xt1' }] }]

async function get(roleId: string, url: string, routerIds: string[] | null = ['support']) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: routerIds ?? undefined }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? usage : t === 'experiments' ? experiments : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a.inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })
}

describe('GET /api/usage/aggregate (ROUT-1100)', () => {
  it('totals per model, token, router and hour match /api/usage', async () => {
    const usageBody = (await get('lead', '/api/usage?period=all')).json()
    for (const groupBy of ['model', 'token', 'router', 'hour', 'day']) {
      const body = (await get('lead', `/api/usage/aggregate?groupBy=${groupBy}&period=all`)).json()
      expect(body.totals.calls).toBe(usageBody.summary.totalCalls)
      expect(body.totals.cost).toBe(usageBody.summary.totalCost)
      expect(body.totals.unpricedCalls).toBe(usageBody.summary.unpricedCalls)
      expect(body.totals.unknownTokenCalls).toBe(usageBody.summary.unknownTokenCalls)
      expect(body.rows.reduce((s: number, r: { calls: number }) => s + r.calls, 0)).toBe(body.totals.calls)
      expect(body.rows.reduce((s: number, r: { inputTokens: number }) => s + r.inputTokens, 0)).toBe(body.totals.inputTokens)
    }
    const byModel = (await get('lead', '/api/usage/aggregate?groupBy=model&period=all')).json().rows
    const gpt = byModel.find((r: { key: string }) => r.key === 'gpt')
    expect(gpt).toMatchObject({ calls: 2, errors: 1, unknownTokenCalls: 1, cost: null, unpricedCalls: 1 })
    expect(gpt.cost).toBe(usageBody.byModel.gpt.cost)
    expect(byModel.find((r: { key: string }) => r.key === 'claude')).toMatchObject({ calls: 3, cachedInputTokens: 40, unknownCacheCalls: 2, latencyMedianMs: 100, latencyP95Ms: 300 })
  })

  it('groups by token with the calls without a token in a declared group, and by hour in UTC', async () => {
    const tokens = (await get('lead', '/api/usage/aggregate?groupBy=token&period=all')).json().rows
    expect(tokens.map((r: { key: string | null }) => r.key).sort()).toEqual([null, 't1', 't2', 't3'])
    expect(tokens.find((r: { key: string | null }) => r.key === null).calls).toBe(1)
    const hours = (await get('lead', '/api/usage/aggregate?groupBy=hour&period=all')).json().rows
    expect(hours.every((r: { key: string }) => /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(r.key))).toBe(true)
    expect(hours.map((r: { key: string }) => r.key)).toEqual([...hours.map((r: { key: string }) => r.key)].sort())
  })

  it('names routers and reads only the ones the user may reach', async () => {
    const rows = (await get('lead', '/api/usage/aggregate?groupBy=router&period=all')).json().rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ key: 'support', label: 'Support', calls: 5 })
    expect((await get('lead', '/api/usage/aggregate?groupBy=router&period=all', null)).json().rows).toHaveLength(2)
  })

  it('applies the filters of /api/usage', async () => {
    const body = (await get('lead', '/api/usage/aggregate?groupBy=model&period=all&tokenIds=t1&outcome=success')).json()
    expect(body.totals.calls).toBe(2)
  })

  it('filters by experiment (ROUT-1021)', async () => {
    expect((await get('lead', '/api/usage/aggregate?groupBy=model&period=all&experimentIds=e1')).json().totals.calls).toBe(1)
    // A call on e1's token without experimentId (attribution migration left it) counts; a router token never does.
    usage.push({ ...usage[0]!, id: 'legacy', tokenId: 'xt1', experimentId: undefined, experimentVariantId: undefined } as never)
    try {
      expect((await get('lead', '/api/usage/aggregate?groupBy=model&period=all&experimentIds=e1')).json().totals.calls).toBe(2)
    } finally { usage.pop() }
  })

  it('compares with the previous window, an empty one included', async () => {
    const from = new Date(Date.now() - 6 * H).toISOString()
    const body = (await get('lead', `/api/usage/aggregate?groupBy=model&period=custom&from=${from}&compare=previous`)).json()
    const claude = body.rows.find((r: { key: string }) => r.key === 'claude')
    expect(claude.calls).toBe(2)
    expect(claude.previous.calls).toBe(0) // the call 30 h ago is outside the 6 h before
    expect(claude.delta.calls).toBe(2)
    expect(claude.delta.latencyMedianMs).toBeNull()
    expect(body.totals.previous.calls).toBe(0)
    expect(body.compareWindow.to < body.window.from).toBe(true)
    const wide = (await get('lead', `/api/usage/aggregate?groupBy=model&period=custom&from=${new Date(Date.now() - 36 * H).toISOString()}&to=${new Date(Date.now() - 12 * H).toISOString()}&compareFrom=${new Date(Date.now() - 60 * H).toISOString()}&compareTo=${new Date(Date.now() - 36 * H).toISOString()}`)).json()
    expect(wide.rows.find((r: { key: string }) => r.key === 'claude')).toMatchObject({ calls: 1, previous: { calls: 0 }, delta: { cost: 5 } })
  })

  it('an open window ends now, as long as the one it is compared with', async () => {
    for (const q of ['period=daily', 'period=weekly', `period=custom&from=${new Date(Date.now() - 6 * H).toISOString()}`]) {
      const before = Date.now()
      const body = (await get('lead', `/api/usage/aggregate?groupBy=token&compare=previous&${q}`)).json()
      const end = Date.parse(body.window.to)
      expect(end).toBeGreaterThanOrEqual(before)
      expect(end).toBeLessThanOrEqual(Date.now())
      const length = (w: { from: string; to: string }) => Date.parse(w.to) - Date.parse(w.from)
      expect(Math.abs(length(body.window) - length(body.compareWindow))).toBeLessThanOrEqual(1)
    }
  })

  it('lines hours of the two windows up by position', async () => {
    const from = new Date(Date.now() - 3 * H).toISOString()
    const body = (await get('lead', `/api/usage/aggregate?groupBy=hour&period=custom&from=${from}&to=${new Date().toISOString()}&compare=previous`)).json()
    expect(body.rows.every((r: { previous: unknown }) => r.previous)).toBe(true)
    expect(body.totals.previous.calls).toBe(0)
  })

  it('rejects a bad query with 400', async () => {
    expect((await get('lead', '/api/usage/aggregate?period=all')).statusCode).toBe(400)
    expect((await get('lead', '/api/usage/aggregate?groupBy=model&compare=previous&period=all')).statusCode).toBe(400)
    expect((await get('lead', '/api/usage/aggregate?groupBy=model&compareFrom=2026-01-01')).statusCode).toBe(400)
    expect((await get('lead', '/api/usage/aggregate?groupBy=model&auxiliary=nope')).statusCode).toBe(400)
  })

  it('403 without report:read', async () => {
    expect((await get('noreport', '/api/usage/aggregate?groupBy=model')).statusCode).toBe(403)
  })
})
