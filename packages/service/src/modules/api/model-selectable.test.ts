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
  verifyToken: vi.fn(() => ({ sub: 'u' })),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../config/permission-guard.js', () => ({
  checkPermissions: vi.fn().mockResolvedValue({ blocked: false, bypassActive: false, unsafe: [] }),
  fixPermissions: vi.fn().mockResolvedValue([]),
  isBypassActive: vi.fn().mockReturnValue(false),
}))

import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import { apiRoutes } from './api.js'
import { modelNotSelectableBody } from './model-refs.js'
import { readConfig, writeConfig } from '../config/loader.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)

const inst = (id: string, connectionId: string, extra: Record<string, unknown> = {}) => ({ id, connectionId, upstreamModelId: id.split('/')[1], contextWindow: 1000, ...extra })
const CONNECTIONS = [
  { id: 'on', label: 'Live', providerId: 'openai', credentials: {}, enabled: true },
  { id: 'off', label: 'Parked', providerId: 'openai', credentials: {}, enabled: false },
]
const INSTANCES = [
  inst('on/ok', 'on'),
  inst('on/ok2', 'on'),
  inst('on/dis', 'on', { enabled: false }),
  inst('on/new', 'on', { enabled: false, isNew: true }),
  inst('on/gone', 'on', { unavailable: 'removed' }),
  inst('off/m', 'off'),
  inst('ghost/m', 'ghost'),
]

const ROUTER = { id: 'r1', name: 'R', tokens: [{ id: 't1', token: 'x' }], models: [{ modelId: 'on/ok' }, { modelId: 'on/dis' }], timeoutMs: 1000 }
const PROFILE = { id: 'p1', kind: 'routing', version: 1, label: 'Mine', selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'on/dis' } }] }
const EXPERIMENT = { id: 'e1', name: 'E', rotation: 'sticky', variants: [], tokens: [], judge: { enabled: true, modelId: 'on/dis', criteria: [], sampleRate: 1 } }

beforeEach(() => {
  const data: Record<string, unknown> = {
    users: [{ id: 'u', email: 'u@x', roleId: 'all', routerIds: [] }],
    roles: [{ id: 'all', name: 'All', permissions: ['router:read', 'router:write', 'token:write', 'model:read', 'model:write', 'profiles:manage', 'experiments:manage', 'optimizers:manage'] }],
    connections: CONNECTIONS,
    instances: INSTANCES,
    routers: [ROUTER],
    profiles: [PROFILE],
    experiments: [EXPERIMENT],
    settings: {},
  }
  mockReadConfig.mockImplementation(async (key: string) => structuredClone(data[key] ?? []))
})
afterEach(() => vi.clearAllMocks())

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers: { authorization: 'Bearer jwt' }, ...(payload ? { payload: payload as object } : {}) })
  await app.close()
  return { status: res.statusCode, body: res.json() }
}

const refused = (res: { status: number; body: any }, ...paths: string[]) => {
  expect(res.body).toMatchObject({ error: 'model_not_selectable' })
  expect(res.status).toBe(400)
  expect(res.body.fields.map((f: { path: string }) => f.path)).toEqual(paths)
  expect(mockWriteConfig).not.toHaveBeenCalled()
}

describe('modelNotSelectableBody', () => {
  it('names the model, the reason and what to do for every non-routable state', async () => {
    const body = await modelNotSelectableBody({ models: ['on/dis', 'on/new', 'on/gone', 'off/m', 'ghost/m', 'on/ok'].map(modelId => ({ modelId })) })
    expect(body!.fields!.map(f => [f.modelId, f.status])).toEqual([
      ['on/dis', 'disabled'], ['on/new', 'new'], ['on/gone', 'unavailable'], ['off/m', 'connection_disabled'], ['ghost/m', 'orphan'],
    ])
    expect(body!.fields![0]).toMatchObject({ path: 'models[0].modelId', message: 'model disabled' })
    expect(body!.message).toContain('Model "off/m" cannot be selected: its connection "Parked" is disabled.')
    expect(body!.message).toContain('routerly model enable on/dis')
  })

  it('accepts ids the saved resource already holds anywhere, unknown ids, labels and the passthrough sentinel', async () => {
    expect(await modelNotSelectableBody({ policies: [{ config: { fallbackModelIds: ['on/dis'] } }] }, ROUTER)).toBeUndefined()
    expect(await modelNotSelectableBody({ name: 'on/dis', models: [{ modelId: 'nope/x' }, { modelId: PASSTHROUGH_MODEL_ID }] })).toBeUndefined()
  })
})

describe('write routes refuse a model that cannot receive traffic', () => {
  it('POST /api/routers: disabled and disabled-connection targets', async () => {
    refused(await call('POST', '/api/routers', { name: 'N', models: [{ modelId: 'on/dis' }, { modelId: 'off/m' }] }), 'models[0].modelId', 'models[1].modelId')
  })

  it('POST /api/routers: a passthrough router is created with the sentinel only', async () => {
    expect((await call('POST', '/api/routers', { name: 'P', kind: 'passthrough' })).status).toBe(201)
  })

  it('PUT /api/routers/:id: a new target, policy fallback, Rewrite or call-config model', async () => {
    refused(await call('PUT', '/api/routers/r1', { models: [...ROUTER.models, { modelId: 'off/m' }] }), 'models[2].modelId')
    refused(await call('PUT', '/api/routers/r1', { policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'on/ok', fallbackModelIds: ['on/new'] } }] }), 'policies[0].config.fallbackModelIds[0]')
    refused(await call('PUT', '/api/routers/r1', { rewrite: { enabled: false, modelId: 'on/gone' } }), 'rewrite.modelId')
    refused(await call('PUT', '/api/routers/r1', { callConfig: { enabled: true, tiers: {}, policies: [{ type: 'llm', enabled: true, config: { model: 'off/m' } }] } }), 'callConfig.policies[0].config.model')
  })

  it('PUT /api/routers/:id: saving unchanged, reordering and removing keep working', async () => {
    expect((await call('PUT', '/api/routers/r1', { models: ROUTER.models })).status).toBe(200)
    expect((await call('PUT', '/api/routers/r1', { models: [...ROUTER.models].reverse() })).status).toBe(200)
    expect((await call('PUT', '/api/routers/r1', { models: [{ modelId: 'on/ok' }] })).status).toBe(200)
  })

  it('PUT /api/routers/:id: a summary reserve must be enabled even when the router names it elsewhere (ROUT-1042)', async () => {
    const compactor = (fb: string[]) => ({ enabled: true, contextCheck: true, mode: 'if-needed', targetPercent: 70, policies: [{ id: 'llm-summary', enabled: true }], summaryModelId: 'on/ok', summaryFallbackModelIds: fb })
    // on/dis is a target of ROUTER: that does not make it a valid new reserve.
    refused(await call('PUT', '/api/routers/r1', { compactor: compactor(['on/ok2', 'on/dis']) }), 'compactor.summaryFallbackModelIds[1]')
    refused(await call('PUT', '/api/routers/r1', { compactor: compactor(['off/m']) }), 'compactor.summaryFallbackModelIds[0]')
    expect((await call('PUT', '/api/routers/r1', { compactor: compactor(['on/ok2']) })).status).toBe(200)
  })

  it('PUT /api/routers/:id: a saved summary reserve later disabled can be kept, reordered or removed (ROUT-1042)', async () => {
    const compactor = (fb: string[]) => ({ enabled: true, contextCheck: true, mode: 'if-needed', targetPercent: 70, policies: [{ id: 'llm-summary', enabled: true }], summaryModelId: 'on/ok', summaryFallbackModelIds: fb })
    mockReadConfig.mockImplementation(async (key: string) => structuredClone(key === 'routers' ? [{ ...ROUTER, compactor: compactor(['on/ok2', 'on/dis']) }] : ({
      users: [{ id: 'u', email: 'u@x', roleId: 'all', routerIds: [] }],
      roles: [{ id: 'all', name: 'All', permissions: ['router:read', 'router:write', 'optimizers:manage'] }],
      connections: CONNECTIONS, instances: INSTANCES, settings: {},
    } as Record<string, unknown>)[key] ?? []))
    expect((await call('PUT', '/api/routers/r1', { compactor: compactor(['on/ok2', 'on/dis']) })).status).toBe(200)
    expect((await call('PUT', '/api/routers/r1', { compactor: compactor(['on/dis', 'on/ok2']) })).status).toBe(200)
    expect((await call('PUT', '/api/routers/r1', { compactor: compactor(['on/ok2']) })).status).toBe(200)
  })

  it('PATCH guardrails and PUT token restrictions', async () => {
    refused(await call('PATCH', '/api/routers/r1/guardrails', { guardrails: { rules: [{ type: 'topic', enabled: true, config: { modelId: 'off/m', allowedTopics: 'a' }, target: 'request' }] } }), 'guardrails.rules[0].config.modelId')
    refused(await call('PUT', '/api/routers/r1/tokens/t1', { models: [{ modelId: 'on/new' }] }), 'models[0].modelId')
  })

  it('profiles: POST, PATCH and a copy that names its source', async () => {
    const llm = (id: string) => [{ type: 'llm', enabled: true, config: { routingModelId: id } }]
    refused(await call('POST', '/api/profiles', { kind: 'routing', label: 'x', policies: llm('on/dis') }), 'policies[0].config.routingModelId')
    refused(await call('PATCH', '/api/profiles/p1', { policies: llm('off/m') }), 'policies[0].config.routingModelId')
    refused(await call('POST', '/api/profiles', { kind: 'routing', label: 'x', baseId: 'p1', policies: llm('on/new') }), 'policies[0].config.routingModelId')
    expect((await call('PATCH', '/api/profiles/p1', { policies: llm('on/dis') })).status).toBe(200)
    const copy = await call('POST', '/api/profiles', { kind: 'routing', label: 'x', baseId: 'p1', policies: llm('on/dis') })
    expect(copy.status).toBe(201)
    expect(copy.body).not.toHaveProperty('baseId')
  })

  it.each([['nope', 'routing'], ['p1', 'security']])('profiles: baseId %s of kind %s is a validation error', async (baseId, kind) => {
    const res = await call('POST', '/api/profiles', { kind, label: 'x', baseId })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'baseId' }] })
  })

  it('experiments: a new judge model is refused, the stored one is kept', async () => {
    const judge = (modelId: string) => ({ enabled: true, modelId, criteria: ['quality'], sampleRate: 1 })
    refused(await call('POST', '/api/experiments', { name: 'new', variants: [], judge: judge('off/m') }), 'judge.modelId')
    refused(await call('PATCH', '/api/experiments/e1', { judge: judge('on/new') }), 'judge.modelId')
    expect((await call('PATCH', '/api/experiments/e1', { judge: judge('on/dis') })).status).toBe(200)
  })
})

describe('GET /api/models', () => {
  it('exposes connectionEnabled and filters by status', async () => {
    const all = await call('GET', '/api/models')
    expect(all.body.find((m: { id: string }) => m.id === 'off/m').connectionEnabled).toBe(false)
    const ids = async (status: string) => (await call('GET', `/api/models?status=${status}`)).body.map((m: { id: string }) => m.id)
    expect(await ids('enabled')).toEqual(['on/ok', 'on/ok2'])
    expect(await ids('connection_disabled')).toEqual(['off/m'])
    expect(await ids('orphan')).toEqual(['ghost/m'])
    expect(await ids('disabled')).toEqual(['on/dis'])
  })

  it('refuses an unknown status', async () => {
    const res = await call('GET', '/api/models?status=nope')
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'validation_failed', fields: [{ path: 'status' }] })
  })

  it('never stores a connectionEnabled sent in input', async () => {
    const res = await call('PUT', `/api/models/${encodeURIComponent('on/ok')}`, { connectionEnabled: false, contextWindow: 2000 })
    expect(res.status).toBe(200)
    const written = mockWriteConfig.mock.calls.find(c => c[0] === 'instances')![1] as Record<string, unknown>[]
    expect(written.every(i => !('connectionEnabled' in i))).toBe(true)
  })
})
