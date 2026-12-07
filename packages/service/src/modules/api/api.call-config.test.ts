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

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []) })

const CONFIG = {
  enabled: true,
  policies: [{ type: 'tokens', enabled: true }],
  clientValues: { effort: 'override' },
  tiers: { low: { effort: 'low', maxOutputTokens: 256, verbosity: 'low' }, high: { effort: 'high', maxOutputTokens: 4096 } },
  thresholds: { mediumFromTokens: 1000, highFromTokens: 8000 },
}
const storedRouter = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [], ...extra,
})

/** One permission through a custom role; `routers` seeds the stored routers. */
function authWith(perm: string, routers: unknown[] = []) {
  mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId: 'role1', routerIds: [] }]
    if (type === 'roles') return [{ id: 'role1', name: 'T', permissions: [perm] }]
    if (type === 'routers') return routers
    return []
  })
  mockWriteConfig.mockResolvedValue(undefined)
  return { authorization: 'Bearer jwt', 'content-type': 'application/json' }
}

async function call(method: 'POST' | 'PUT', url: string, headers: Record<string, string>, payload: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers, payload: JSON.stringify(payload) })
  await app.close()
  return res
}

const lastWrittenRouters = () => {
  const call = mockWriteConfig.mock.calls.filter(c => c[0] === 'routers').at(-1)
  return call?.[1] as any[]
}

describe('POST /api/routers — callConfig', () => {
  it('stores a valid callConfig (200 family, router:write)', async () => {
    const res = await call('POST', '/api/routers', authWith('router:write'), { name: 'New', callConfig: CONFIG })
    expect(res.statusCode).toBe(201)
    expect(res.json().callConfig).toEqual(CONFIG)
    expect(lastWrittenRouters()[0].callConfig).toEqual(CONFIG)
  })

  it('stores nothing when callConfig is absent or null', async () => {
    for (const body of [{ name: 'A' }, { name: 'B', callConfig: null }]) {
      const res = await call('POST', '/api/routers', authWith('router:write'), body)
      expect(res.statusCode).toBe(201)
      expect('callConfig' in res.json()).toBe(false)
    }
  })

  it('rejects an invalid callConfig with 400', async () => {
    const res = await call('POST', '/api/routers', authWith('router:write'), { name: 'X', callConfig: { enabled: true, tiers: { low: { maxOutputTokens: 4 } } } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('invalid_call_config')
    expect(res.json().fields[0]).toEqual({ path: 'tiers.low.maxOutputTokens', message: expect.any(String) })
  })

  it('enabled without the policies key: 400 invalid_call_config on policies; [] and a disabled config are accepted (ROUT-306)', async () => {
    const { policies: _p, ...noPolicies } = CONFIG
    const bad = await call('POST', '/api/routers', authWith('router:write'), { name: 'X', callConfig: noPolicies })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('invalid_call_config')
    expect(bad.json().fields[0]).toMatchObject({ path: 'policies', message: expect.stringContaining('no default policy any more') })
    for (const callConfig of [{ ...noPolicies, policies: [] }, { ...noPolicies, enabled: false }]) {
      expect((await call('POST', '/api/routers', authWith('router:write'), { name: 'X', callConfig })).statusCode).toBe(201)
    }
  })

  it('returns 403 without router:write', async () => {
    const res = await call('POST', '/api/routers', authWith('router:read'), { name: 'X', callConfig: CONFIG })
    expect(res.statusCode).toBe(403)
  })
})

describe('PUT /api/routers/:id — callConfig', () => {
  it('keeps the stored callConfig when the field is omitted', async () => {
    const res = await call('PUT', '/api/routers/r1', authWith('router:write', [storedRouter({ callConfig: CONFIG })]), { name: 'R2' })
    expect(res.statusCode).toBe(200)
    expect(res.json().callConfig).toEqual(CONFIG)
  })

  it('replaces it with a valid object', async () => {
    const next = { enabled: false, tiers: {} }
    const res = await call('PUT', '/api/routers/r1', authWith('router:write', [storedRouter({ callConfig: CONFIG })]), { callConfig: next })
    expect(res.statusCode).toBe(200)
    expect(lastWrittenRouters()[0].callConfig).toEqual(next)
  })

  it('removes the key on null', async () => {
    const res = await call('PUT', '/api/routers/r1', authWith('router:write', [storedRouter({ callConfig: CONFIG })]), { callConfig: null })
    expect(res.statusCode).toBe(200)
    expect('callConfig' in lastWrittenRouters()[0]).toBe(false)
    expect('callConfig' in res.json()).toBe(false)
  })

  it.each([
    ['unknown key', { enabled: true, tiers: {}, extra: 1 }],
    ['missing enabled', { tiers: {} }],
    ['bad effort', { enabled: true, tiers: { low: { effort: 'max' } } }],
    ['maxOutputTokens above range', { enabled: true, tiers: { low: { maxOutputTokens: 1_000_001 } } }],
    ['unknown tier', { enabled: true, tiers: { huge: {} } }],
    ['bad clientValues policy', { enabled: true, tiers: {}, clientValues: { effort: 'always' } }],
    ['medium threshold not below high', { enabled: true, tiers: {}, thresholds: { mediumFromTokens: 17000 } }],
  ])('rejects %s with 400 and writes nothing', async (_name, callConfig) => {
    const res = await call('PUT', '/api/routers/r1', authWith('router:write', [storedRouter()]), { callConfig })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('invalid_call_config')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('returns 403 without router:write', async () => {
    const res = await call('PUT', '/api/routers/r1', authWith('router:read', [storedRouter()]), { callConfig: CONFIG })
    expect(res.statusCode).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})

describe('callConfig.fixedEffortPerTask on routers (ROUT-1132)', () => {
  const FIXED = { ...CONFIG, fixedEffortPerTask: true }
  /** A user with a built-in role (no custom role stored). */
  function authAs(roleId: string, routers: unknown[] = []) {
    mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
    mockReadConfig.mockImplementation(async (type: string) => {
      if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId, routerIds: [] }]
      if (type === 'routers') return routers
      return []
    })
    mockWriteConfig.mockResolvedValue(undefined)
    return { authorization: 'Bearer jwt', 'content-type': 'application/json' }
  }

  it('is saved and read back on POST and PUT; absent stays absent (nothing turned on)', async () => {
    const created = await call('POST', '/api/routers', authAs('operator'), { name: 'F', callConfig: FIXED })
    expect(created.statusCode).toBe(201)
    expect(lastWrittenRouters()[0].callConfig.fixedEffortPerTask).toBe(true)
    const updated = await call('PUT', '/api/routers/r1', authAs('admin', [storedRouter({ callConfig: CONFIG })]), { callConfig: FIXED })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().callConfig.fixedEffortPerTask).toBe(true)
    const kept = await call('PUT', '/api/routers/r1', authAs('admin', [storedRouter({ callConfig: CONFIG })]), { name: 'R2' })
    expect('fixedEffortPerTask' in kept.json().callConfig).toBe(false)
  })

  it('a value that is not a boolean is a 400 invalid_call_config on its path', async () => {
    const res = await call('PUT', '/api/routers/r1', authAs('admin', [storedRouter()]), { callConfig: { ...CONFIG, fixedEffortPerTask: 1 } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'invalid_call_config', fields: [{ path: 'fixedEffortPerTask' }] })
  })

  it('needs router:write: viewer 403, operator and admin 200', async () => {
    for (const [role, status] of [['viewer', 403], ['operator', 200], ['admin', 200]] as const) {
      expect((await call('PUT', '/api/routers/r1', authAs(role, [storedRouter()]), { callConfig: FIXED })).statusCode).toBe(status)
    }
  })
})
