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
const mockVerify = vi.hoisted(() => vi.fn(() => ({ sub: 'admin' })))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: mockVerify, generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/permission-guard.js', () => ({
  checkPermissions: vi.fn().mockResolvedValue({ blocked: false, bypassActive: false, unsafe: [] }),
  fixPermissions: vi.fn().mockResolvedValue([]),
  isBypassActive: vi.fn().mockReturnValue(false),
}))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)

const inst = (id: string, extra: Record<string, unknown> = {}) => ({ id, connectionId: 'on', upstreamModelId: id.split('/')[1], contextWindow: 1000, cost: {}, ...extra })
const INSTANCES = [
  inst('on/chat'),
  inst('on/chat2'),
  inst('on/emb', { capabilities: { embedding: true } }),
  inst('on/dis', { enabled: false }),
]
const router = (extra: Record<string, unknown> = {}) => ({ id: 'r1', name: 'R', tokens: [], members: [], models: [{ modelId: 'on/chat' }], policies: [], ...extra })
const userOf = (roleId: string) => ({ id: roleId, email: `${roleId}@x.io`, passwordHash: 'h', roleId, routerIds: [] })

let routers: unknown[]
beforeEach(() => {
  routers = [router(), router({ id: 'pt', name: 'PT', kind: 'passthrough' }), router({ id: 'orc', name: 'Orc', kind: 'orchestrator', candidates: [] })]
  mockVerify.mockReturnValue({ sub: 'admin' })
  const data = (): Record<string, unknown> => ({
    users: ['admin', 'operator', 'viewer'].map(userOf),
    roles: [
      { id: 'admin', name: 'Admin', permissions: ['router:read', 'router:write', 'model:read', 'model:write'] },
      { id: 'operator', name: 'Operator', permissions: ['router:read', 'router:write', 'model:read', 'model:write'] },
      { id: 'viewer', name: 'Viewer', permissions: ['router:read'] },
    ],
    connections: [{ id: 'on', label: 'Live', providerId: 'openai', credentials: {}, enabled: true }],
    instances: INSTANCES,
    routers,
    profiles: [], experiments: [], settings: {},
  })
  mockReadConfig.mockImplementation(async (key: string) => structuredClone(data()[key] ?? []))
})
afterEach(() => vi.clearAllMocks())

async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, as = 'admin') {
  mockVerify.mockReturnValue({ sub: as })
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers: { authorization: 'Bearer jwt' }, ...(payload !== undefined ? { payload: payload as object } : {}) })
  await app.close()
  return { status: res.statusCode, body: res.statusCode === 204 ? undefined : res.json() as any }
}
const written = (key = 'routers') => mockWriteConfig.mock.calls.filter(c => c[0] === key).at(-1)?.[1] as any[]
const stored = (id = 'r1') => written().find(r => r.id === id)
const rejected = (res: { status: number; body: any }, path: string) => {
  expect(res.status).toBe(400)
  expect(res.body).toMatchObject({ error: expect.stringMatching(/validation_failed|model_not_selectable/), fields: [expect.objectContaining({ path })] })
  expect(mockWriteConfig).not.toHaveBeenCalled()
}
const OFF = { enabled: false }
const CLIENT = { enabled: true, serveWith: 'client-model' }
const MODELS = { enabled: true, serveWith: 'models', modelIds: ['on/chat2', 'on/chat'] }

describe('auxiliaryRequests on routers (ROUT-1220)', () => {
  it.each([['off', OFF], ['client', CLIENT], ['models', MODELS]])('PUT saves and rereads the %s form', async (_n, cfg) => {
    const put = await call('PUT', '/api/routers/r1', { auxiliaryRequests: cfg })
    expect(put.status).toBe(200)
    expect(put.body.auxiliaryRequests).toEqual(cfg)
    expect(stored().auxiliaryRequests).toEqual(cfg)
    routers = written()
    expect((await call('GET', '/api/routers')).body.find((r: any) => r.id === 'r1').auxiliaryRequests).toEqual(cfg)
  })

  it.each([['client', CLIENT], ['models', MODELS]])('POST saves the %s form (the field is not ignored on create)', async (_n, cfg) => {
    const res = await call('POST', '/api/routers', { name: 'New', models: [], auxiliaryRequests: cfg })
    expect(res.status).toBe(201)
    expect(res.body.auxiliaryRequests).toEqual(cfg)
    expect(written().find(r => r.name === 'New').auxiliaryRequests).toEqual(cfg)
  })

  it('a new router without the field has none: off, nothing implied (L12)', async () => {
    const res = await call('POST', '/api/routers', { name: 'Plain', models: [] })
    expect(res.status).toBe(201)
    expect(written().find(r => r.name === 'Plain')).not.toHaveProperty('auxiliaryRequests')
  })

  it('null removes it, an absent field leaves it as it is', async () => {
    routers = [router({ auxiliaryRequests: MODELS })]
    expect((await call('PUT', '/api/routers/r1', { name: 'R2' })).body.auxiliaryRequests).toEqual(MODELS)
    const cleared = await call('PUT', '/api/routers/r1', { auxiliaryRequests: null })
    expect(cleared.status).toBe(200)
    expect(stored()).not.toHaveProperty('auxiliaryRequests')
  })

  it.each([
    ['unknown serveWith', { enabled: true, serveWith: 'everyone' }, 'auxiliaryRequests.serveWith'],
    ['enabled without serveWith', { enabled: true }, 'auxiliaryRequests.serveWith'],
    ['enabled not a boolean', { enabled: 'yes', serveWith: 'client-model' }, 'auxiliaryRequests.enabled'],
    ['models without modelIds', { enabled: true, serveWith: 'models' }, 'auxiliaryRequests.modelIds'],
    ['models with an empty list', { enabled: true, serveWith: 'models', modelIds: [] }, 'auxiliaryRequests.modelIds'],
    ['duplicates', { enabled: true, serveWith: 'models', modelIds: ['on/chat', 'on/chat'] }, 'auxiliaryRequests.modelIds'],
    ['modelIds with client-model', { enabled: true, serveWith: 'client-model', modelIds: ['on/chat'] }, 'auxiliaryRequests.modelIds'],
    ['an embedding model', { enabled: true, serveWith: 'models', modelIds: ['on/emb'] }, 'auxiliaryRequests.modelIds[0]'],
    ['a disabled model', { enabled: true, serveWith: 'models', modelIds: ['on/dis'] }, 'auxiliaryRequests.modelIds[0]'],
    ['a model that does not exist', { enabled: true, serveWith: 'models', modelIds: ['on/nope'] }, 'auxiliaryRequests.modelIds[0]'],
    ['an unknown key', { enabled: false, extra: 1 }, 'auxiliaryRequests'],
  ])('PUT refuses %s with 400 and the field', async (_n, cfg, path) => {
    rejected(await call('PUT', '/api/routers/r1', { auxiliaryRequests: cfg }), path)
  })

  it('POST refuses the same way', async () => {
    rejected(await call('POST', '/api/routers', { name: 'N', models: [], auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['on/emb'] } }), 'auxiliaryRequests.modelIds[0]')
  })

  it.each(['pt', 'orc'])('is refused on %s (kind passthrough/orchestrator), PUT and POST', async (id) => {
    rejected(await call('PUT', `/api/routers/${id}`, { auxiliaryRequests: CLIENT }), 'auxiliaryRequests')
    rejected(await call('POST', '/api/routers', { name: 'K', kind: id === 'pt' ? 'passthrough' : 'orchestrator', candidates: [], auxiliaryRequests: CLIENT }), 'auxiliaryRequests')
  })

  it('a dedicated model need not be one of the router targets', async () => {
    expect((await call('PUT', '/api/routers/r1', { auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['on/chat2'] } })).status).toBe(200)
  })

  it('saving again a stored list that holds a model disabled meanwhile still works', async () => {
    routers = [router({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['on/dis'] } })]
    expect((await call('PUT', '/api/routers/r1', { auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['on/dis'] } })).status).toBe(200)
  })

  it('a kind switch away from router drops the setting', async () => {
    routers = [router({ auxiliaryRequests: CLIENT })]
    const sw = await call('PUT', '/api/routers/r1', { kind: 'orchestrator', candidates: [] }); expect(sw.body).toBeTruthy(); expect(sw.status).toBe(200)
    expect(stored()).not.toHaveProperty('auxiliaryRequests')
  })
})

describe('auxiliaryRequests permissions (ROUT-1220)', () => {
  it.each(['admin', 'operator'])('%s writes and reads it', async (role) => {
    expect((await call('PUT', '/api/routers/r1', { auxiliaryRequests: CLIENT }, role)).status).toBe(200)
    expect((await call('POST', '/api/routers', { name: `By ${role}`, models: [], auxiliaryRequests: CLIENT }, role)).status).toBe(201)
  })

  it('viewer reads the field and gets 403 on POST and PUT, nothing written', async () => {
    routers = [router({ auxiliaryRequests: CLIENT })]
    expect((await call('GET', '/api/routers', undefined, 'viewer')).body[0].auxiliaryRequests).toEqual(CLIENT)
    expect((await call('PUT', '/api/routers/r1', { auxiliaryRequests: OFF }, 'viewer')).status).toBe(403)
    expect((await call('POST', '/api/routers', { name: 'V', models: [], auxiliaryRequests: CLIENT }, 'viewer')).status).toBe(403)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})

describe('auxiliaryRequests and model references (ROUT-1220)', () => {
  beforeEach(() => { routers = [router({ models: [{ modelId: 'on/chat' }], auxiliaryRequests: MODELS })] })

  it('the usages list shows the router that holds the model only in modelIds', async () => {
    const res = await call('POST', '/api/models/usages', { ids: ['on/chat2'] })
    expect(res.body.usages).toEqual([{ modelId: 'on/chat2', type: 'router', id: 'r1', name: 'R' }])
  })

  it('deleting it without cascade is 409 model_in_use naming the router, nothing written', async () => {
    const res = await call('DELETE', '/api/models/on%2Fchat2')
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('model_in_use')
    expect(res.body.usages.map((u: { id: string }) => u.id)).toEqual(['r1'])
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('with cascade the id leaves modelIds and the rest of the setting is kept', async () => {
    const res = await call('DELETE', '/api/models/on%2Fchat2?cascade=true')
    expect(res.status).toBe(204)
    expect(stored().auxiliaryRequests.modelIds).toEqual(['on/chat'])
    expect(stored().auxiliaryRequests).toMatchObject({ enabled: true, serveWith: 'models' })
  })

  it('with cascade, deleting the last dedicated model removes the setting (off), never an empty list the API refuses', async () => {
    routers = [router({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['on/chat2'] } })]
    const res = await call('DELETE', '/api/models/on%2Fchat2?cascade=true')
    expect(res.status).toBe(204)
    expect(stored()).not.toHaveProperty('auxiliaryRequests')
    routers = written()
    mockWriteConfig.mockClear()
    expect((await call('PUT', '/api/routers/r1', { name: 'R' })).status).toBe(200)
  })

  it('disabling the model changes nothing in the router, which can be saved again unchanged', async () => {
    expect((await call('POST', '/api/models/state', { ids: ['on/chat2'], enabled: false })).status).toBeLessThan(300)
    expect(written('routers')).toBeUndefined()
    routers = [router({ auxiliaryRequests: MODELS })]
    expect((await call('PUT', '/api/routers/r1', { auxiliaryRequests: MODELS })).status).toBe(200)
  })
})
