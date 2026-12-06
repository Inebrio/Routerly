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
const mockWriteConfig = vi.mocked(writeConfig as (key: string, value: unknown) => Promise<void>)
const mockVerifyToken = vi.mocked(verifyToken)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockReadConfig.mockImplementation(async () => []) })

// A fake subscription (a custom connection flagged quota-based), a second one, and a pay-per-use one.
const connections = [
  { id: 'sub-a', providerId: 'custom', label: 'A', credentials: {}, enabled: true, quotaBased: true },
  { id: 'pay-d', providerId: 'openai', label: 'D', credentials: {}, enabled: true },
  { id: 'pay-e', providerId: 'mistral', label: 'E', credentials: {}, enabled: true },
]
const instance = (id: string, connectionId: string, cost?: [number, number]) => ({
  id, connectionId, upstreamModelId: id.split('/')[1], contextWindow: 8000,
  ...(cost ? { cost: { inputPerMillion: cost[0], outputPerMillion: cost[1] } } : {}),
})
const instances = [
  instance('sa/main', 'sub-a'), instance('sa/t1', 'sub-a'), instance('sa/t2', 'sub-a'),
  instance('pd/gpt', 'pay-d', [1, 3]), instance('pe/mini', 'pay-e', [0.2, 0.6]),
]

const stored = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, tokens: [], members: [], models: [], policies: [], ...extra })
const llm = (routingModelId: string, fallbackModelIds: string[] = []) => ({ type: 'llm', enabled: true, config: { routingModelId, fallbackModelIds } })

/** A user with `permissions`, optionally limited to `routerIds`; config seeded with the fake connections. */
function as(permissions: string[], routers: unknown[], opts: { routerIds?: string[]; profiles?: unknown[] } = {}) {
  mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u1', email: 'u@x.io', roleId: 'role1', routerIds: opts.routerIds ?? [] }]
    if (type === 'roles') return [{ id: 'role1', name: 'T', permissions }]
    if (type === 'routers') return routers
    if (type === 'connections') return connections
    if (type === 'instances') return instances
    if (type === 'profiles') return opts.profiles ?? []
    return []
  })
  return { authorization: 'Bearer jwt' }
}

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, payload?: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) })
  await app.close()
  return res
}

const codes = (w: { code: string }[]) => w.map(x => x.code)

describe('routingWarnings on the router responses (ROUT-1112)', () => {
  const shares = stored('r-shares', { models: [{ modelId: 'sa/t1' }, { modelId: 'pe/mini' }], policies: [llm('sa/main', ['pd/gpt'])] })
  const noReserve = stored('r-noreserve', { models: [{ modelId: 'pd/gpt' }], policies: [llm('sa/main')] })
  const single = stored('r-single', { models: [{ modelId: 'sa/t1' }, { modelId: 'sa/t2' }] })
  const healthy = stored('r-healthy', { models: [{ modelId: 'pd/gpt' }, { modelId: 'pe/mini' }], policies: [llm('pe/mini', ['pd/gpt'])] })
  const all = [shares, noReserve, single, healthy]

  it('GET /api/routers returns the three codes on a fake subscription and [] on a healthy router', async () => {
    const res = await call('GET', '/api/routers', as(['router:read'], all))
    expect(res.statusCode).toBe(200)
    const byId = Object.fromEntries(res.json().map((r: any) => [r.id, r.routingWarnings]))
    expect(codes(byId['r-shares'])).toEqual(['routing_model_shares_subscription'])
    expect(byId['r-shares'][0]).toMatchObject({ source: 'llm-policy', modelId: 'sa/main', connectionId: 'sub-a', targetModelIds: ['sa/t1'] })
    expect(codes(byId['r-noreserve'])).toEqual(['routing_model_no_reserve'])
    expect(byId['r-noreserve'][0]).toMatchObject({ reserves: 'none' })
    expect(codes(byId['r-single'])).toEqual(['targets_single_subscription'])
    expect(byId['r-healthy']).toEqual([])
  })

  it('GET /api/routers/:id carries the same field', async () => {
    const res = await call('GET', '/api/routers/r-single', as(['router:read'], all))
    expect(codes(res.json().routingWarnings)).toEqual(['targets_single_subscription'])
  })

  it('a routing profile that carries the llm policy is read like the router own policies', async () => {
    const profile = { id: 'subscription-routing', kind: 'routing', version: 1, label: 'P', builtin: false, selector: 'argmax', fallbackStrategy: 'next-best', policies: [llm('sa/main')] }
    const router = stored('r-bound', { routingProfileId: 'subscription-routing', models: [{ modelId: 'sa/t1' }, { modelId: 'pe/mini' }] })
    const res = await call('GET', '/api/routers', as(['router:read'], [router], { profiles: [profile] }))
    expect(codes(res.json()[0].routingWarnings).sort()).toEqual(['routing_model_no_reserve', 'routing_model_shares_subscription'])
  })

  it('the passthrough sentinel silences targets_single_subscription; a passthrough router carries the field', async () => {
    const pass = stored('r-pass', { kind: 'passthrough', models: [{ modelId: '__passthrough__' }, { modelId: 'sa/t1' }] })
    const res = await call('GET', '/api/routers', as(['router:read'], [pass]))
    expect(res.json()[0].routingWarnings).toEqual([])
  })

  it('an orchestrator has no routingWarnings field', async () => {
    const res = await call('GET', '/api/routers', as(['router:read'], [stored('o', { kind: 'orchestrator', candidates: [] })]))
    expect(res.json()[0]).not.toHaveProperty('routingWarnings')
  })

  it('a router without an llm policy has no routing-model warning', async () => {
    const router = stored('r', { routingModelId: 'sa/main', models: [{ modelId: 'pd/gpt' }] })
    const res = await call('GET', '/api/routers', as(['router:read'], [router]))
    expect(res.json()[0].routingWarnings).toEqual([])
  })

  describe('permissions', () => {
    it('403 without router:read', async () => {
      const res = await call('GET', '/api/routers', as(['model:read'], all))
      expect(res.statusCode).toBe(403)
    })

    it('router:read without model:read: suggestions come only from the targets of the router', async () => {
      const res = await call('GET', '/api/routers/r-shares', as(['router:read'], all))
      expect(res.json().routingWarnings[0].suggestedModelIds).toEqual(['pe/mini'])
    })

    it('router:read with model:read: the registry fills the suggestions, cheapest first', async () => {
      const res = await call('GET', '/api/routers/r-single', as(['router:read', 'model:read'], all))
      expect(res.json().routingWarnings[0].suggestedModelIds).toEqual(['pe/mini', 'pd/gpt'])
      const without = await call('GET', '/api/routers/r-single', as(['router:read'], all))
      expect(without.json().routingWarnings[0].suggestedModelIds).toEqual([])
    })

    it('a user limited to some routers sees only theirs, warnings included', async () => {
      const res = await call('GET', '/api/routers', as(['router:read'], all, { routerIds: ['r-single'] }))
      expect(res.json().map((r: any) => r.id)).toEqual(['r-single'])
      expect(codes(res.json()[0].routingWarnings)).toEqual(['targets_single_subscription'])
      const other = await call('GET', '/api/routers/r-shares', as(['router:read'], all, { routerIds: ['r-single'] }))
      expect(other.statusCode).toBe(403)
    })
  })

  describe('every router answer has the same shape', () => {
    it('PUT /api/routers/:id/profiles answers with routingWarnings, effectiveRouting and the explicit switches', async () => {
      const profile = { id: 'subscription-routing', kind: 'routing', version: 1, label: 'P', builtin: false, selector: 'argmax', fallbackStrategy: 'next-best', policies: [llm('sa/main')] }
      const router = stored('r1', { models: [{ modelId: 'sa/t1' }, { modelId: 'pe/mini' }] })
      const res = await call('PUT', '/api/routers/r1/profiles', as(['router:write'], [router], { profiles: [profile] }), { routing: 'subscription-routing' })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(codes(body.routingWarnings).sort()).toEqual(['routing_model_no_reserve', 'routing_model_shares_subscription'])
      expect(body.effectiveRouting.routingProfile.id).toBe('subscription-routing')
      expect(body).toMatchObject({ kind: 'router', optimizersEnabled: false, securityEnabled: false })
      expect(body.tokens).toEqual([])
    })

    it('PUT /api/routers/:id answers with routingWarnings and never stores one sent in the body', async () => {
      const router = stored('r1', { models: [{ modelId: 'pd/gpt' }] })
      const res = await call('PUT', '/api/routers/r1', as(['router:write'], [router]), { name: 'renamed', routingWarnings: [{ code: 'forged' }], effectiveRouting: {} })
      expect(res.statusCode).toBe(200)
      expect(res.json().routingWarnings).toEqual([])
      const saved = (mockWriteConfig.mock.calls.find(c => c[0] === 'routers')![1] as any[])[0]
      expect(saved).not.toHaveProperty('routingWarnings')
      expect(saved).not.toHaveProperty('effectiveRouting')
    })

    it('POST /api/routers answers with routingWarnings and effectiveRouting', async () => {
      const res = await call('POST', '/api/routers', as(['router:write'], []), { name: 'New', models: [{ modelId: 'sa/t1' }, { modelId: 'sa/t2' }] })
      expect(res.statusCode).toBe(201)
      expect(codes(res.json().routingWarnings)).toEqual(['targets_single_subscription'])
      expect(res.json()).toHaveProperty('effectiveRouting')
      expect(res.json().token).toEqual(expect.any(String))
    })

    it('a stored copy of a derived field is not echoed back', async () => {
      const router = stored('r1', { models: [{ modelId: 'pd/gpt' }], routingWarnings: [{ code: 'forged' }] })
      const res = await call('GET', '/api/routers/r1', as(['router:read'], [router]))
      expect(res.json().routingWarnings).toEqual([])
    })
  })
})
