import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

// In-memory stand-in for the config store, with the real abort semantics of updateConfig.
const store: Record<string, any[]> = {}
vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super('abort') }
  }
  return {
    ConfigUpdateAbort,
    readConfig: vi.fn(async (k: string) => store[k] ?? []),
    writeConfig: vi.fn(),
    getOrCreateSecret: vi.fn(),
    updateConfig: vi.fn(async (k: string, fn: (c: any[]) => any) => { const next = await fn(store[k] ?? []); store[k] = next; return next }),
  }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { apiRoutes } from './api.js'
import { verifyToken } from '../auth/jwt.js'

const mockVerifyToken = vi.mocked(verifyToken)

function as(...perms: string[]) {
  mockVerifyToken.mockReturnValue({ sub: 'u' } as any)
  store.users = [{ id: 'u', email: 'u@x.io', roleId: 'r', routerIds: [] }]
  store.roles = [{ id: 'r', name: 'R', permissions: perms }]
  return { authorization: 'Bearer valid' }
}

const calls = { metric: 'calls', windowType: 'period', period: 'daily', value: 5 }
const group = (id: string, over: Record<string, any> = {}) =>
  ({ id, name: id, routerIds: [], limits: [calls], createdAt: '2026-01-01T00:00:00Z', ...over })

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k]
  store.routers = [
    { id: 'r1', name: 'One', tokens: [], members: [], models: [] },
    { id: 'r2', name: 'Two', tokens: [], members: [], models: [] },
    { id: 'o1', name: 'Orch', kind: 'orchestrator', tokens: [], members: [], models: [] },
  ]
})
afterEach(() => vi.clearAllMocks())

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, payload?: unknown) {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  const res = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) })
  await app.close()
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null }
}

describe('permissions (authorized / not authorized)', () => {
  it('read needs spend-groups:read', async () => {
    store.spendGroups = [group('g1')]
    expect((await call('GET', '/api/spend-groups', as('spend-groups:read'))).status).toBe(200)
    expect((await call('GET', '/api/spend-groups/g1', as('spend-groups:read'))).status).toBe(200)
    const denied = await call('GET', '/api/spend-groups', as('report:read'))
    expect(denied.status).toBe(403)
    expect(denied.body.error).toBe('forbidden')
    expect((await call('GET', '/api/spend-groups/g1', as('spend-groups:manage'))).status).toBe(403)
  })

  it('write routes need spend-groups:manage, read alone is refused and nothing changes', async () => {
    store.spendGroups = [group('g1')]
    const ro = as('spend-groups:read')
    expect((await call('POST', '/api/spend-groups', ro, { name: 'x' })).status).toBe(403)
    expect((await call('PATCH', '/api/spend-groups/g1', ro, { name: 'y' })).status).toBe(403)
    expect((await call('DELETE', '/api/spend-groups/g1', ro)).status).toBe(403)
    expect(store.spendGroups).toHaveLength(1)
    expect(store.spendGroups[0].name).toBe('g1')
  })
})

describe('GET returns the current usage of each limit', () => {
  it('sums the successful records of the group routers and of its child groups', async () => {
    store.spendGroups = [group('org', { routerIds: ['r1'] }), group('team', { routerIds: ['r2'], parentId: 'org' })]
    const rec = (id: string, routerId: string, outcome = 'success') => ({ id, timestamp: new Date().toISOString(), routerId, modelId: 'm', inputTokens: 1, outputTokens: 1, cost: 1, latencyMs: 1, outcome, callType: 'completion' })
    store.usage = [rec('a', 'r1'), rec('b', 'r2'), rec('c', 'r2'), rec('d', 'r2', 'error')]
    const { body } = await call('GET', '/api/spend-groups', as('spend-groups:read'))
    expect(body.find((g: any) => g.id === 'org').usage[0]).toMatchObject({ metric: 'calls', value: 5, current: 3, remaining: 2 })
    expect(body.find((g: any) => g.id === 'team').usage[0]).toMatchObject({ current: 2 })
  })
})

describe('POST', () => {
  it('creates a group with routers and limits', async () => {
    const { status, body } = await call('POST', '/api/spend-groups', as('spend-groups:manage'), { name: ' Team A ', routerIds: ['r1', 'r1'], limits: [calls] })
    expect(status).toBe(201)
    expect(body).toMatchObject({ name: 'Team A', routerIds: ['r1'], limits: [calls] })
    expect(store.spendGroups).toHaveLength(1)
  })

  it('400 validation_failed with fields: provider_units is not allowed, value must be > 0', async () => {
    const h = as('spend-groups:manage')
    const bad = await call('POST', '/api/spend-groups', h, { name: 'x', limits: [{ ...calls, metric: 'provider_units' }] })
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('validation_failed')
    expect(bad.body.fields[0].path).toContain('metric')
    expect((await call('POST', '/api/spend-groups', h, { name: 'x', limits: [{ ...calls, value: 0 }] })).status).toBe(400)
    expect((await call('POST', '/api/spend-groups', h, { name: '' })).status).toBe(400)
  })

  it('409 on a duplicate name (case-insensitive)', async () => {
    store.spendGroups = [group('g1', { name: 'Team' })]
    const r = await call('POST', '/api/spend-groups', as('spend-groups:manage'), { name: 'team' })
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('spend_group_name_taken')
  })

  it('a router belongs to one group only: 409; unknown router 404; orchestrator 422; unknown parent 404', async () => {
    store.spendGroups = [group('g1', { routerIds: ['r1'] })]
    const h = as('spend-groups:manage')
    expect((await call('POST', '/api/spend-groups', h, { name: 'n', routerIds: ['r1'] })).body.error).toBe('spend_group_router_taken')
    expect((await call('POST', '/api/spend-groups', h, { name: 'n', routerIds: ['zz'] })).status).toBe(404)
    expect((await call('POST', '/api/spend-groups', h, { name: 'n', routerIds: ['o1'] })).body.error).toBe('spend_group_router_unsupported')
    expect((await call('POST', '/api/spend-groups', h, { name: 'n', parentId: 'nope' })).body.error).toBe('spend_group_not_found')
  })
})

describe('PATCH', () => {
  it('updates fields, moves routers and clears the parent with null', async () => {
    store.spendGroups = [group('org'), group('team', { parentId: 'org', routerIds: ['r1'] })]
    const h = as('spend-groups:manage')
    const r = await call('PATCH', '/api/spend-groups/team', h, { routerIds: ['r1', 'r2'], parentId: null, limits: [] })
    expect(r.status).toBe(200)
    expect(r.body.routerIds).toEqual(['r1', 'r2'])
    expect(r.body.parentId).toBeUndefined()
    expect(r.body.limits).toEqual([])
  })

  it('422 spend_group_cycle when the parent is a descendant or itself', async () => {
    store.spendGroups = [group('a'), group('b', { parentId: 'a' }), group('c', { parentId: 'b' })]
    const h = as('spend-groups:manage')
    expect((await call('PATCH', '/api/spend-groups/a', h, { parentId: 'c' })).body.error).toBe('spend_group_cycle')
    expect((await call('PATCH', '/api/spend-groups/a', h, { parentId: 'a' })).status).toBe(422)
  })

  it('404 on an unknown group; empty body is 400', async () => {
    const h = as('spend-groups:manage')
    expect((await call('PATCH', '/api/spend-groups/zz', h, { name: 'x' })).status).toBe(404)
    store.spendGroups = [group('g1')]
    expect((await call('PATCH', '/api/spend-groups/g1', h, {})).status).toBe(400)
  })
})

describe('DELETE', () => {
  it('removes the group and moves its children to its parent', async () => {
    store.spendGroups = [group('org'), group('team', { parentId: 'org' }), group('sub', { parentId: 'team' })]
    expect((await call('DELETE', '/api/spend-groups/team', as('spend-groups:manage'))).status).toBe(204)
    expect(store.spendGroups.map((g: any) => g.id)).toEqual(['org', 'sub'])
    expect(store.spendGroups[1].parentId).toBe('org')
  })

  it('children of a deleted top-level group become top-level; 404 when unknown', async () => {
    store.spendGroups = [group('org'), group('team', { parentId: 'org' })]
    await call('DELETE', '/api/spend-groups/org', as('spend-groups:manage'))
    expect(store.spendGroups[0].parentId).toBeUndefined()
    expect((await call('DELETE', '/api/spend-groups/org', as('spend-groups:manage'))).status).toBe(404)
  })
})

describe('deleting a router', () => {
  it('removes it from its spend group', async () => {
    store.spendGroups = [group('g1', { routerIds: ['r1', 'r2'] })]
    const r = await call('DELETE', '/api/routers/r1', as('router:write'))
    expect(r.status).toBe(204)
    expect(store.spendGroups[0].routerIds).toEqual(['r2'])
  })
})
