import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { BUILT_IN_ROLES } from '../auth/roles.js'

afterEach(() => vi.clearAllMocks())

// Routing memory on the usage record and the timeline event (ROUT-1301): same permission as the other usage fields, report:read.
const memory = { turn: 3, loggedTurns: 2, state: 'continued' }
const base = { timestamp: new Date().toISOString(), inputTokens: 100, outputTokens: 5, cost: 1, outcome: 'success', latencyMs: 1, routerId: 'support' }
const usage = [
  { ...base, id: 'with', traceId: 'tr1', callType: 'routing', purpose: 'llm', modelId: 'haiku', cachedInputTokens: 80, routingMemory: memory },
  { ...base, id: 'without', traceId: 'tr2', callType: 'routing', purpose: 'llm', modelId: 'haiku' },
]
const roles = [...BUILT_IN_ROLES, { id: 'noreport', name: 'noreport', permissions: ['router:read'] }]
const routers = [{ id: 'support', name: 'support', tokens: [] }]

async function app(roleId: string) {
  const user = { id: 'u', email: 'u@x', roleId, routerIds: ['support'] }
  vi.mocked(verifyToken).mockReturnValue({ sub: user.id } as never)
  vi.mocked(readConfig as (key: string) => Promise<unknown>).mockImplementation(async (t) =>
    t === 'users' ? [user] : t === 'roles' ? roles.filter(r => !BUILT_IN_ROLES.some(b => b.id === r.id)) : t === 'routers' ? routers : t === 'usage' ? usage : [])
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const get = async (roleId: string, url: string) => (await app(roleId)).inject({ method: 'GET', url, headers: { authorization: 'Bearer x' } })

describe('routing memory in the usage API (ROUT-1301)', () => {
  it.each(['admin', 'operator', 'viewer'])('%s sees routingMemory on the list, the detail and the timeline, and no field where the record has none', async (role) => {
    const list = (await get(role, '/api/usage')).json().records as Array<Record<string, unknown>>
    expect(list.find(r => r.id === 'with')?.routingMemory).toEqual(memory)
    expect(list.find(r => r.id === 'without')).not.toHaveProperty('routingMemory')
    expect((await get(role, '/api/usage/with')).json().routingMemory).toEqual(memory)
    expect((await get(role, '/api/usage/without')).json()).not.toHaveProperty('routingMemory')
    const events = (await get(role, '/api/timeline/tr1')).json().events as Array<Record<string, unknown>>
    expect(events.find(e => e.recordId === 'with')?.routingMemory).toEqual(memory)
  })

  it('403 without report:read, on the list, the detail and the timeline', async () => {
    for (const url of ['/api/usage', '/api/usage/with', '/api/timeline/tr1']) expect((await get('noreport', url)).statusCode).toBe(403)
  })
})
