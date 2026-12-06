import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../notifications/sender.js', () => ({ sendTestNotification: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import { apiRoutes } from './api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { getTrace, getTraceRouterId } from '../trace/store.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockUpdateConfig = vi.mocked(updateConfig as any)
const mockWriteConfig = vi.mocked(writeConfig as any)
const mockVerifyToken = vi.mocked(verifyToken)
afterEach(() => vi.clearAllMocks())

const routers = [
  { id: 'support', name: 'support', tokens: [] },
  { id: 'research', name: 'research', tokens: [] },
]
const usage = [
  { id: 'u1', routerId: 'support', timestamp: new Date().toISOString(), modelId: 'm1', inputTokens: 1, outputTokens: 1, cost: 1, outcome: 'success', callType: 'completion', latencyMs: 1 },
  { id: 'u2', routerId: 'research', timestamp: new Date().toISOString(), modelId: 'm1', inputTokens: 1, outputTokens: 1, cost: 1, outcome: 'success', callType: 'completion', latencyMs: 1 },
]
const roles = [{ id: 'lead', name: 'lead', permissions: ['router:read', 'router:write', 'report:read', 'token:write'] }]

async function app(user: any) {
  mockVerifyToken.mockReturnValue({ sub: user.id } as any)
  mockReadConfig.mockImplementation(async (t: string) =>
    t === 'users' ? [user] : t === 'roles' ? roles : t === 'routers' ? routers : t === 'usage' ? usage : [])
  mockUpdateConfig.mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig))
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const h = { authorization: 'Bearer x' }
const carol = { id: 'carol', email: 'c@x', roleId: 'lead', routerIds: ['support'] }
const unscoped = { id: 'bob', email: 'b@x', roleId: 'lead', routerIds: [] }

describe('router profile assignment scope (ROUT-626)', () => {
  const put = (a: Awaited<ReturnType<typeof app>>, id: string) => a.inject({ method: 'PUT', url: `/api/routers/${id}/profiles`, headers: h, payload: { security: null } })
  it('403 router_not_assigned on a router outside the scope', async () => {
    const r = await put(await app(carol), 'research')
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('router_not_assigned')
  })
  it('does not write anything when refused', async () => {
    await put(await app(carol), 'research')
    expect(mockUpdateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })
  it('allows the assigned router', async () => {
    expect((await put(await app(carol), 'support')).statusCode).toBe(200)
  })
  it('unscoped user reaches every router', async () => {
    expect((await put(await app(unscoped), 'research')).statusCode).toBe(200)
  })
})

describe('router assignment scoping (ROUT-596)', () => {
  it('lists only assigned routers', async () => {
    const r = await (await app(carol)).inject({ method: 'GET', url: '/api/routers', headers: h })
    expect(r.json().map((p: any) => p.id)).toEqual(['support'])
  })
  it('403 on token create for a non-assigned router', async () => {
    const r = await (await app(carol)).inject({ method: 'POST', url: '/api/routers/research/tokens', headers: h, payload: {} })
    expect(r.statusCode).toBe(403)
  })
  it('allows token create on an assigned router', async () => {
    const r = await (await app(carol)).inject({ method: 'POST', url: '/api/routers/support/tokens', headers: h, payload: {} })
    expect(r.statusCode).toBe(200)
  })
  it('usage report hides non-assigned routers', async () => {
    const r = await (await app(carol)).inject({ method: 'GET', url: '/api/usage?routerId=research', headers: h })
    expect(r.statusCode).toBe(200)
    expect(JSON.stringify(r.json())).not.toContain('"u2"')
    expect(r.json().records ?? []).toHaveLength(0)
  })
  it('creator membership does not scope an admin without routerIds', async () => {
    const a = await app(unscoped)
    mockReadConfig.mockImplementation(async (t: string) =>
      t === 'users' ? [unscoped] : t === 'roles' ? roles : t === 'routers' ? [{ ...routers[0], members: [{ userId: 'bob', role: 'admin', origin: 'creator' }] }, routers[1]] : [])
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: h })).json()).toHaveLength(2)
  })
  it('unscoped user sees everything', async () => {
    const a = await app(unscoped)
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: h })).json()).toHaveLength(2)
    expect((await a.inject({ method: 'POST', url: '/api/routers/research/tokens', headers: h, payload: {} })).statusCode).toBe(200)
  })
})

describe('router scope on timeline, traces, optimizers (ROUT-596)', () => {
  it('timeline hides records of non-assigned routers', async () => {
    const r = await (await app(carol)).inject({ method: 'GET', url: '/api/timeline', headers: h })
    expect(r.statusCode).toBe(200)
    expect(JSON.stringify(r.json())).not.toContain('u2')
    expect(JSON.stringify(r.json())).toContain('u1')
  })
  it('timeline detail of a non-assigned router is 404 for carol, 200 for unscoped', async () => {
    expect((await (await app(carol)).inject({ method: 'GET', url: '/api/timeline/u2', headers: h })).statusCode).toBe(404)
    expect((await (await app(unscoped)).inject({ method: 'GET', url: '/api/timeline/u2', headers: h })).statusCode).toBe(200)
  })
  it('optimizer preview on a non-assigned router is 403 router_not_assigned', async () => {
    const r = await (await app(carol)).inject({ method: 'POST', url: '/api/optimizers/preview', headers: h, payload: { routerId: 'research', sampleMessages: [{ role: 'user', content: 'x' }] } })
    expect(r.statusCode).toBe(403)
  })
  it('403 uses the router_not_assigned code', async () => {
    const r = await (await app(carol)).inject({ method: 'POST', url: '/api/routers/research/tokens', headers: h, payload: {} })
    expect(r.json().error).toBe('router_not_assigned')
  })
  it('trace of a non-assigned router is 404 for carol, 200 for unscoped', async () => {
    vi.mocked(getTrace).mockReturnValue([{ panel: 'request' }] as any)
    vi.mocked(getTraceRouterId).mockReturnValue('research')
    expect((await (await app(carol)).inject({ method: 'GET', url: '/api/traces/t1', headers: h })).statusCode).toBe(404)
    expect((await (await app(unscoped)).inject({ method: 'GET', url: '/api/traces/t1', headers: h })).statusCode).toBe(200)
  })
})
