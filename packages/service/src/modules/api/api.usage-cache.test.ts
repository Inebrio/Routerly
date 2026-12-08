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

const base = { timestamp: new Date().toISOString(), outputTokens: 5, cost: 1, outcome: 'success', callType: 'completion', latencyMs: 1 }
const usage = [
  { ...base, id: 'full', routerId: 'support', modelId: 'claude', inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300, taskId: 'abc' },
  { ...base, id: 'reads', routerId: 'support', modelId: 'gpt', inputTokens: 1000, cachedInputTokens: 0 },
  // Written before the cache was measured everywhere: readable as it is.
  { ...base, id: 'old', routerId: 'support', modelId: 'old', inputTokens: 50 },
  { ...base, id: 'hidden', routerId: 'research', modelId: 'claude', inputTokens: 9000, cachedInputTokens: 9000 },
]
const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:read', 'report:read'] },
  { id: 'noreport', name: 'noreport', permissions: ['router:read'] },
]
const routers = [{ id: 'support', name: 'support', tokens: [] }, { id: 'research', name: 'research', tokens: [] }]

async function app(roleId: string) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: ['support'] }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? usage : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const get = async (roleId: string, url: string) => (await app(roleId)).inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })

describe('prompt cache in the usage API (ROUT-1135)', () => {
  it('summary and byModel give reads, writes, input outside the cache and the calls without data', async () => {
    const body = (await get('lead', '/api/usage')).json()
    expect(body.summary).toMatchObject({ cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 1100, unknownCacheCalls: 1 })
    expect(body.byModel.claude).toMatchObject({ cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100, unknownCacheCalls: 0 })
    expect(body.byModel.gpt).toMatchObject({ cachedInputTokens: 0, cacheCreationInputTokens: null, uncachedInputTokens: 1000 })
    expect(body.byModel.old).toMatchObject({ cachedInputTokens: null, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 1 })
  })

  it('records and record detail carry the derived input outside the cache, only when measured', async () => {
    const records = (await get('lead', '/api/usage')).json().records as Array<Record<string, unknown>>
    expect(records.find(r => r.id === 'full')).toMatchObject({ uncachedInputTokens: 100, taskId: 'abc' })
    expect(records.find(r => r.id === 'old')).not.toHaveProperty('uncachedInputTokens')
    expect((await get('lead', '/api/usage/full')).json()).toMatchObject({ cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100 })
    expect((await get('lead', '/api/usage/old')).json()).not.toHaveProperty('uncachedInputTokens')
  })

  it('a router that is not assigned adds nothing and its record is not found', async () => {
    expect((await get('lead', '/api/usage')).json().summary.cachedInputTokens).toBe(600)
    expect((await get('lead', '/api/usage/hidden')).statusCode).toBe(404)
  })

  it('403 without report:read, on the list and on the detail', async () => {
    expect((await get('noreport', '/api/usage')).statusCode).toBe(403)
    expect((await get('noreport', '/api/usage/full')).statusCode).toBe(403)
  })
})

describe('prompt cache in the metrics (ROUT-1135)', () => {
  it('has a cache_write series next to cached, only for values the provider reported', () => {
    const samples = [...aggregate(usage as never, (id) => id, (id) => ({ model: id, provider: 'p' })).tokens.values()]
    const of = (model: string, type: string) => samples.find(s => s.labels['model'] === model && s.labels['type'] === type && s.labels['router'] === 'support')?.value
    expect(of('claude', 'cache_write')).toBe(300)
    expect(of('gpt', 'cached')).toBe(0)
    expect(of('gpt', 'cache_write')).toBeUndefined()
    expect(of('old', 'cached')).toBeUndefined()
  })
})
