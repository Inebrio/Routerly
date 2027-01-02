import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) {
      super(`config update aborted (status ${status})`)
    }
  }
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  const updateConfig = vi.fn(async (key: string, mutate: (current: unknown) => unknown | Promise<unknown>) => {
    const current = await readConfig(key)
    const next = await mutate(current)
    if (next !== current) await writeConfig(key, next)
    return next
  })
  return { readConfig, writeConfig, updateConfig, ConfigUpdateAbort, getOrCreateSecret: vi.fn(), effectivePort: (s: { port: number }) => s.port }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/permission-guard.js', () => ({
  checkPermissions: vi.fn().mockResolvedValue({ blocked: false, bypassActive: false, unsafe: [] }),
  fixPermissions: vi.fn().mockResolvedValue([]),
  isBypassActive: vi.fn().mockReturnValue(false),
}))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []) })

const base = { tokens: [], members: [], models: [], policies: [] }
const target = { ...base, id: 'cand', name: 'Candidate' }
const orch = { ...base, id: 'orch', name: 'Orch', kind: 'orchestrator', candidates: [{ routerId: 'cand' }] }
const plain = { ...base, id: 'plain', name: 'Plain' }
const pass = { ...base, id: 'pass', name: 'Pass', kind: 'passthrough', models: [{ modelId: '__passthrough__' }] }
const roles = [{ id: 'reader', name: 'Reader', permissions: ['router:read'] }]

/** Signs in as a user of one role over the given routers. `operator` and `viewer` are the built-in roles. */
function as(roleId: string, routers: unknown[], routerIds: string[] = []) {
  mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId, routerIds }]
    if (type === 'roles') return roles
    if (type === 'routers') return structuredClone(routers)
    return []
  })
}

async function put(url: string, payload: Record<string, unknown>) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method: 'PUT', url, headers: { authorization: 'Bearer jwt' }, payload })
  await app.close()
  return res
}
const assign = (id: string, payload: Record<string, unknown>) => put(`/api/routers/${id}/profiles`, payload)
const routerWrites = () => mockWriteConfig.mock.calls.filter(([key]) => key === 'routers')

const all = [target, orch, plain, pass]

describe('routing profiles and orchestrators (ROUT-937)', () => {
  it('refuses to assign a routing profile to an orchestrator: 422 with the field, nothing written', async () => {
    as('operator', all)
    const res = await assign('orch', { routing: 'auto' })
    expect(res.statusCode).toBe(422)
    const body = res.json()
    expect(body.error).toBe('routing_profile_unsupported')
    expect(body.message).toContain('orchestrator')
    expect(body.message).toMatch(/^A routing profile cannot be assigned to an orchestrator: /)
    expect(body.fields).toEqual([{ path: 'routing', message: body.message }])
    expect(routerWrites()).toHaveLength(0)
  })

  it('refuses the whole body when it also assigns another kind', async () => {
    as('operator', all)
    const res = await assign('orch', { routing: 'auto', optimizer: 'optimizer-safe' })
    expect(res.statusCode).toBe(422)
    expect(routerWrites()).toHaveLength(0)
  })

  it('lets an orchestrator go back to custom, and routers and passthroughs take a profile', async () => {
    as('operator', [target, { ...orch, routingProfileId: 'auto' }, plain, pass])
    const custom = await assign('orch', { routing: { mode: 'custom' } })
    expect(custom.statusCode).toBe(200)
    expect(custom.json()).not.toHaveProperty('routingProfileId')
    for (const id of ['plain', 'pass']) {
      const res = await assign(id, { routing: 'auto' })
      expect(res.statusCode).toBe(200)
      expect(res.json().routingProfileId).toBe('auto')
    }
  })

  it.each(['viewer', 'reader'])('answers 403 before the 422 to a %s (no router:write)', async (role) => {
    as(role, all)
    const res = await assign('orch', { routing: 'auto' })
    expect(res.statusCode).toBe(403)
    expect(routerWrites()).toHaveLength(0)
  })

  it('answers 403 router_not_assigned outside the user scope', async () => {
    as('operator', all, ['plain'])
    const res = await assign('orch', { routing: 'auto' })
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('router_not_assigned')
  })

  it('drops the routing profile when a router becomes an orchestrator, and records it', async () => {
    as('operator', [target, { ...plain, routingProfileId: 'auto', profileId: 'fast' }])
    const res = await put('/api/routers/plain', { kind: 'orchestrator', candidates: [{ routerId: 'cand' }] })
    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('routingProfileId')
    expect(res.json()).not.toHaveProperty('profileId')
    const stored = (routerWrites()[0]![1] as any[]).find(r => r.id === 'plain')
    expect(stored).not.toHaveProperty('routingProfileId')
    expect(stored).not.toHaveProperty('profileId')
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'router:update', details: expect.objectContaining({ id: 'plain', routingProfileRemoved: 'auto' }) }))
  })

  it('keeps the routing profile of a router that stays a router', async () => {
    as('operator', [{ ...plain, routingProfileId: 'auto' }])
    const res = await put('/api/routers/plain', { name: 'Plain 2' })
    expect(res.statusCode).toBe(200)
    expect(res.json().routingProfileId).toBe('auto')
  })

  it('a viewer cannot change the kind: 403, the profile stays', async () => {
    as('viewer', [target, { ...plain, routingProfileId: 'auto' }])
    const res = await put('/api/routers/plain', { kind: 'orchestrator', candidates: [{ routerId: 'cand' }] })
    expect(res.statusCode).toBe(403)
    expect(routerWrites()).toHaveLength(0)
  })
})
