import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super(`config update aborted (status ${status})`) }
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
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid-1234') }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []); mockWriteConfig.mockResolvedValue(undefined) })

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

const testUser = { id: 'test-user-id', email: 't@example.com', roleId: 'test-role', routerIds: [] }
/** Grants exactly one permission via a custom role; `data` seeds the remaining config reads. */
function authWith(perm: string, data: Record<string, any[]> = {}) {
  mockVerifyToken.mockReturnValue({ sub: 'test-user-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [testUser]
    if (type === 'roles') return [{ id: 'test-role', name: 'Test', permissions: [perm] }]
    return data[type] ?? []
  })
  return { authorization: 'Bearer valid-jwt-token' }
}
const written = (key: string) => mockWriteConfig.mock.calls.filter((c) => c[0] === key).at(-1)?.[1]


const connection = { id: 'c1', providerId: 'openai', label: 'Main', credentials: {}, enabled: true }


// ROUT-1058: quotaLastResort on routers and quotaBased on connections, with the permission and 403 checks.
const routerConfig = { id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [] }

describe('quotaLastResort on /api/routers (ROUT-1058)', () => {
  it('POST stores the switch when written explicitly, and PUT changes only what is sent', async () => {
    const app = await buildApp()
    const created = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'Q', quotaLastResort: true } })
    expect(created.statusCode).toBe(201)
    expect(written('routers').at(-1).quotaLastResort).toBe(true)
    const headers = authWith('router:write', { routers: [routerConfig] })
    const on = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers, payload: { quotaLastResort: true } })
    expect(on.statusCode).toBe(200)
    expect(on.json().quotaLastResort).toBe(true)
    const keep = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers, payload: { name: 'R2' } })
    expect(keep.statusCode).toBe(200)
    expect(keep.json()).not.toHaveProperty('quotaLastResort')
    await app.close()
  })

  it('POST without the field writes quotaLastResort true on a router of kind router; an explicit false stays false', async () => {
    const app = await buildApp()
    const created = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'Q' } })
    expect(created.statusCode).toBe(201)
    expect(written('routers').at(-1).quotaLastResort).toBe(true)
    expect(created.json().quotaLastResort).toBe(true)
    const off = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'Q2', quotaLastResort: false } })
    expect(off.statusCode).toBe(201)
    expect(written('routers').at(-1).quotaLastResort).toBe(false)
    await app.close()
  })

  it('POST without the field leaves passthrough and orchestrator routers without quotaLastResort', async () => {
    const app = await buildApp()
    for (const kind of ['passthrough', 'orchestrator']) {
      const res = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: `K-${kind}`, kind } })
      expect(res.statusCode).toBe(201)
      expect(written('routers').at(-1)).not.toHaveProperty('quotaLastResort')
    }
    await app.close()
  })

  it('absent stays absent: a router saved before ROUT-1058 is not switched on (L12)', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [routerConfig] }), payload: { name: 'R' } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()).not.toHaveProperty('quotaLastResort')
  })

  it('rejects a non-boolean with 400 validation_failed on POST and PUT', async () => {
    const app = await buildApp()
    const post = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'Q', quotaLastResort: 'yes' } })
    const put = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [routerConfig] }), payload: { quotaLastResort: 'yes' } })
    await app.close()
    for (const res of [post, put]) {
      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({ error: 'validation_failed', message: 'Invalid quotaLastResort', fields: [{ path: 'quotaLastResort', message: 'expected a boolean' }] })
    }
  })

  it('rejects true on passthrough and orchestrator routers, and drops a stored value when the kind changes away from router', async () => {
    const app = await buildApp()
    for (const kind of ['passthrough', 'orchestrator']) {
      const post = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:write'), payload: { name: 'X', kind, quotaLastResort: true } })
      expect(post.statusCode).toBe(400)
      expect(post.json().fields).toEqual([{ path: 'quotaLastResort', message: 'only routers of kind router demote candidates by policy' }])
    }
    const drop = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:write', { routers: [{ ...routerConfig, quotaLastResort: true }] }), payload: { kind: 'orchestrator' } })
    await app.close()
    expect(drop.statusCode).toBe(200)
    expect(drop.json()).not.toHaveProperty('quotaLastResort')
  })

  it('returns 403 to a user without router:write (POST and PUT), and writes nothing', async () => {
    const app = await buildApp()
    const post = await app.inject({ method: 'POST', url: '/api/routers', headers: authWith('router:read'), payload: { name: 'Q', quotaLastResort: true } })
    const put = await app.inject({ method: 'PUT', url: '/api/routers/r1', headers: authWith('router:read', { routers: [routerConfig] }), payload: { quotaLastResort: true } })
    await app.close()
    expect(post.statusCode).toBe(403)
    expect(put.statusCode).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})

describe('quotaBased on /api/connections (ROUT-1058)', () => {
  const create = { providerId: 'openai', label: 'Main', credentials: { apiKey: 'sk' }, enabled: true, catalogSync: false }

  it('POST stores true or false; PATCH null removes the stored value (back to derived)', async () => {
    const app = await buildApp()
    const created = await app.inject({ method: 'POST', url: '/api/connections', headers: authWith('connections:manage'), payload: { ...create, quotaBased: false } })
    expect(created.statusCode).toBe(201)
    expect(created.json().quotaBased).toBe(false)
    const headers = authWith('connections:manage', { connections: [{ ...connection, quotaBased: true }] })
    const off = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers, payload: { quotaBased: false } })
    expect(off.json().quotaBased).toBe(false)
    const headers2 = authWith('connections:manage', { connections: [{ ...connection, quotaBased: true }] })
    const derived = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers: headers2, payload: { quotaBased: null } })
    await app.close()
    expect(derived.statusCode).toBe(200)
    expect(written('connections')[0]).not.toHaveProperty('quotaBased')
  })

  it('rejects a non-boolean with 400 and forbids a user without connections:manage with 403', async () => {
    const app = await buildApp()
    const invalid = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers: authWith('connections:manage', { connections: [connection] }), payload: { quotaBased: 'yes' } })
    const forbidden = await app.inject({ method: 'PATCH', url: '/api/connections/c1', headers: authWith('connections:read', { connections: [connection] }), payload: { quotaBased: true } })
    await app.close()
    expect(invalid.statusCode).toBe(400)
    expect(forbidden.statusCode).toBe(403)
  })
})
