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

import { stripModelRefs } from './instance-delete.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

const chat = { id: 'gpt', name: 'gpt', provider: 'openai', endpoint: 'https://x', cost: { inputPerMillion: 1, outputPerMillion: 1 } }
const jev = { ...chat, id: 'jev', name: 'jev', provider: 'typesafe' }
const jev2 = { ...jev, id: 'jev2', name: 'jev2' }
const { instances, connections } = splitModelsIntoInstancesConnections([chat, jev, jev2] as never)
const policy = (config: unknown, enabled = true) => ({ type: 'decision', enabled, config })
const GOOD = { mode: 'models', model: 'jev', fallbackModelIds: ['jev2'], minConfidence: 0.4, timeoutMs: 4000 }

function authWith(perm: string, routers: unknown[] = [], profiles: unknown[] = []) {
  mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId: 'role1', routerIds: [] }]
    if (type === 'roles') return [{ id: 'role1', name: 'T', permissions: [perm] }]
    if (type === 'routers') return routers
    if (type === 'profiles') return profiles
    if (type === 'instances') return instances
    if (type === 'connections') return connections
    return []
  })
  mockWriteConfig.mockResolvedValue(undefined)
  return { authorization: 'Bearer jwt', 'content-type': 'application/json' }
}

async function call(method: 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, payload: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers, payload: JSON.stringify(payload) })
  await app.close()
  return res
}

const stored = (policies: unknown[] = [], extra: Record<string, unknown> = {}) => ({ id: 'r1', name: 'R', tokens: [], members: [], models: [], policies, ...extra })
const routingProfile = (policies: unknown[] = []) => ({ id: 'p1', kind: 'routing', version: 1, label: 'P', policies, selector: 'argmax', fallbackStrategy: 'next-best', builtin: false })

const INVALID: Array<[string, unknown, string]> = [
  ['no mode', { model: 'jev' }, 'policies[0].config.mode'],
  ['mode unknown', { ...GOOD, mode: 'bogus' }, 'policies[0].config.mode'],
  ['no model', { mode: 'models' }, 'policies[0].config.model'],
  ['unknown model', { ...GOOD, model: 'nope' }, 'policies[0].config.model'],
  ['chat model', { ...GOOD, model: 'gpt' }, 'policies[0].config.model'],
  ['chat reserve', { ...GOOD, fallbackModelIds: ['gpt'] }, 'policies[0].config.fallbackModelIds[0]'],
  ['repeated reserve', { ...GOOD, fallbackModelIds: ['jev'] }, 'policies[0].config.fallbackModelIds[0]'],
  ['minConfidence above 1', { ...GOOD, minConfidence: 1.5 }, 'policies[0].config.minConfidence'],
  ['timeout 0', { ...GOOD, timeoutMs: 0 }, 'policies[0].config.timeoutMs'],
  ['unknown key', { ...GOOD, extra: 1 }, 'policies[0].config'],
  ['intents not a record', { ...GOOD, mode: 'intents', intents: [] }, 'policies[0].config.intents'],
]

describe('decision policy config validation (ROUT-894)', () => {
  const routes = [
    ['POST /api/routers', 'POST', '/api/routers', 'router:write', (p: unknown[]) => ({ name: 'New', policies: p }), 201],
    ['PUT /api/routers/:id', 'PUT', '/api/routers/r1', 'router:write', (p: unknown[]) => ({ policies: p }), 200],
    ['POST /api/profiles', 'POST', '/api/profiles', 'profiles:manage', (p: unknown[]) => ({ kind: 'routing', label: 'N', policies: p, selector: 'argmax', fallbackStrategy: 'next-best' }), 201],
    ['PATCH /api/profiles/:id', 'PATCH', '/api/profiles/p1', 'profiles:manage', (p: unknown[]) => ({ policies: p }), 200],
  ] as const

  describe.each(routes)('%s', (_n, method, url, perm, body, ok) => {
    const send = (policies: unknown[]) => call(method, url, authWith(perm, [stored()], [routingProfile()]), body(policies))

    it('accepts a valid config, and a disabled policy left incomplete', async () => {
      expect((await send([policy(GOOD)])).statusCode).toBe(ok)
      expect((await send([policy({ mode: 'models' }, false)])).statusCode).toBe(ok)
      expect((await send([policy(undefined, false)])).statusCode).toBe(ok)
    })

    it.each(INVALID)('400 with the field: %s', async (_c, config, path) => {
      const res = await send([policy(config)])
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', message: 'Invalid decision policy config' })
      expect(res.json().fields.map((f: { path: string }) => f.path)).toContain(path)
    })

    it('a disabled policy with a wrong value is still rejected', async () => {
      expect((await send([policy({ minConfidence: 2 }, false)])).statusCode).toBe(400)
    })
  })

  it('an entry already stored and left unchanged does not block the update (model removed by a cascade)', async () => {
    const left = policy({ mode: 'models' })
    const res = await call('PUT', '/api/routers/r1', authWith('router:write', [stored([left])]), { name: 'R2', policies: [left] })
    expect(res.statusCode).toBe(200)
  })

  it('orchestrators reject the decision policy', async () => {
    const res = await call('POST', '/api/routers', authWith('router:write', [stored()]), { name: 'O', kind: 'orchestrator', candidates: [{ routerId: 'r1' }], policies: [policy(GOOD)] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('Orchestrators only support')
  })
})

describe('model cascade delete and the decision policy (ROUT-894)', () => {
  const strip = (config: unknown) => stripModelRefs({ policies: [policy(config)] }, new Set(['jev'])).policies[0]!.config
  it('promotes the first reserve, or drops the model when there is none', () => {
    expect(strip(GOOD)).toEqual({ mode: 'models', model: 'jev2', minConfidence: 0.4, timeoutMs: 4000 })
    expect(strip({ mode: 'models', model: 'jev' })).toEqual({ mode: 'models' })
    expect(strip({ mode: 'models', model: 'x', fallbackModelIds: ['jev'] })).toEqual({ mode: 'models', model: 'x', fallbackModelIds: [] })
  })
})

describe('decision policy, mode intents (ROUT-895)', () => {
  const intentsConfig = (intents: unknown, extra: Record<string, unknown> = {}) => ({ mode: 'intents', model: 'jev', ...extra, intents })
  const ok = { 'customer support': { examples: ['I want a refund'], candidate_models: ['gpt'] } }
  const routerWith = (models: string[]) => stored([], { models: models.map(modelId => ({ modelId })) })
  const create = (policies: unknown[], models: string[]) =>
    call('POST', '/api/routers', authWith('router:write', [stored()]), { name: 'New', models: models.map(modelId => ({ modelId })), policies })

  it('accepts intents whose models are on the router, and a disabled one left incomplete', async () => {
    expect((await create([policy(intentsConfig(ok))], ['gpt', 'jev'])).statusCode).toBe(201)
    expect((await create([policy(intentsConfig(undefined), false)], ['gpt'])).statusCode).toBe(201)
  })

  it('an intent model that is not a model of the router: 400 with its path', async () => {
    const res = await create([policy(intentsConfig({ 'customer support': { examples: ['refund'], candidate_models: ['jev2'] } }))], ['gpt', 'jev'])
    expect(res.statusCode).toBe(400)
    expect(res.json().fields).toEqual([expect.objectContaining({ path: 'policies[0].config.intents.customer support.candidate_models[0]' })])
  })

  it.each([
    ['no intent', {}, 'policies[0].config.intents'],
    ['no example', { x: { examples: [], candidate_models: ['gpt'] } }, 'policies[0].config.intents.x.examples'],
    ['no model', { x: { examples: ['a'], candidate_models: [] } }, 'policies[0].config.intents.x.candidate_models'],
    ['an unknown field in an intent', { x: { examples: ['a'], candidate_models: ['gpt'], label: 'z' } }, 'policies[0].config.intents.x'],
  ])('enabled with %s: 400 with the field', async (_c, intents, path) => {
    const res = await create([policy(intentsConfig(intents))], ['gpt', 'jev'])
    expect(res.statusCode).toBe(400)
    expect(res.json().fields.map((f: { path: string }) => f.path)).toContain(path)
  })

  it('PUT checks the intent models against the stored router models when the body has none', async () => {
    const send = (intents: unknown) => call('PUT', '/api/routers/r1', authWith('router:write', [routerWith(['gpt', 'jev'])]), { policies: [policy(intentsConfig(intents))] })
    expect((await send(ok)).statusCode).toBe(200)
    const res = await send({ 'customer support': { examples: ['refund'], candidate_models: ['jev2'] } })
    expect(res.statusCode).toBe(400)
    expect(res.json().fields[0].path).toBe('policies[0].config.intents.customer support.candidate_models[0]')
  })

  it('a profile has no router: its intent models only need to be registered', async () => {
    const send = (intents: unknown) => call('POST', '/api/profiles', authWith('profiles:manage'), { kind: 'routing', label: 'N', selector: 'argmax', fallbackStrategy: 'next-best', policies: [policy(intentsConfig(intents))] })
    expect((await send(ok)).statusCode).toBe(201)
    expect((await send({ x: { examples: ['a'], candidate_models: ['nope'] } })).json().fields[0].message).toContain('not found')
  })

  it('a cascade delete takes a model out of the intents; an intent named "label" is walked too', () => {
    const cfg = { mode: 'intents', model: 'jev', intents: { label: { examples: ['a'], candidate_models: ['gpt', 'jev2'] }, name: { examples: ['b'], candidate_models: ['gpt'] } } }
    const out = stripModelRefs(cfg, new Set(['gpt'])) as typeof cfg
    expect(out.intents.label.candidate_models).toEqual(['jev2'])
    expect(out.intents.name.candidate_models).toEqual([])
    expect(out.intents.name.examples).toEqual(['b'])
  })
})
