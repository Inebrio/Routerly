import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

// In-memory stand-in for the config store, with the real abort semantics of updateConfig (writes are serialised).
const store: Record<string, any[]> = {}
vi.mock('../config/loader.js', () => {
  class ConfigUpdateAbort extends Error {
    constructor(public readonly status: number, public readonly body: unknown) { super('abort') }
  }
  let queue: Promise<unknown> = Promise.resolve()
  return {
    ConfigUpdateAbort,
    readConfig: vi.fn(async (k: string) => store[k] ?? []),
    writeConfig: vi.fn(),
    getOrCreateSecret: vi.fn(),
    effectivePort: vi.fn(),
    updateConfig: vi.fn((k: string, fn: (c: any[]) => any) => {
      const run = queue.then(async () => { const next = await fn(store[k] ?? []); store[k] = next; return next })
      queue = run.catch(() => {})
      return run
    }),
  }
})
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { API_ERROR_CODES } from '@routerly/shared'
import { apiRoutes } from './api.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'

const mockVerifyToken = vi.mocked(verifyToken)

function as(...perms: string[]) {
  mockVerifyToken.mockReturnValue({ sub: 'u' } as any)
  store.users = [
    { id: 'u', email: 'u@x.io', roleId: 'r', routerIds: [] },
    { id: 'ann', email: 'ann@x.io', roleId: 'r', routerIds: [] },
  ]
  store.roles = [{ id: 'r', name: 'R', permissions: perms }]
  return { authorization: 'Bearer valid' }
}
const reader = () => as('spend-groups:read')
const full = () => as('spend-groups:read', 'spend-groups:manage', 'model:read', 'user:read')

const calls = { metric: 'calls', windowType: 'period', period: 'daily', value: 5 }
const limit = (id: string, over: Record<string, any> = {}) =>
  ({ id, userId: 'ann', limits: [calls], createdAt: '2026-01-01T00:00:00Z', ...over })
const group = (id: string, over: Record<string, any> = {}) =>
  ({ id, name: `Group ${id}`, routerIds: [], limits: [calls], createdAt: '2026-01-01T00:00:00Z', ...over })
const instance = (id: string, over: Record<string, any> = {}) =>
  ({ id, connectionId: 'c1', upstreamModelId: id.split('/').pop(), cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 1000, ...over })
const rec = (over: Record<string, any> = {}) =>
  ({ id: Math.random().toString(), timestamp: new Date().toISOString(), routerId: 'r1', modelId: 'oa/m1', userId: 'ann', inputTokens: 1, outputTokens: 1, cost: 1, latencyMs: 1, outcome: 'success', callType: 'completion', ...over })

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k]
  store.routers = [{ id: 'r1', name: 'One', tokens: [], members: [], models: [] }, { id: 'r2', name: 'Two', tokens: [], members: [], models: [] }]
  store.connections = [{ id: 'c1', providerId: 'openai', label: 'c', enabled: true, endpoint: 'https://x' }]
  store.instances = [instance('oa/m1'), instance('oa/m2')]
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

describe('permissions', () => {
  it('read needs spend-groups:read', async () => {
    store.spendLimits = [limit('l1')]
    expect((await call('GET', '/api/spend-limits', reader())).status).toBe(200)
    expect((await call('GET', '/api/spend-limits/l1', reader())).status).toBe(200)
    expect((await call('GET', '/api/spend-limits', as('model:read'))).status).toBe(403)
    expect((await call('GET', '/api/spend-limits/l1', as('spend-groups:manage'))).status).toBe(403)
  })

  it('writes need spend-groups:manage: read alone is refused and nothing changes', async () => {
    store.spendLimits = [limit('l1')]
    const ro = reader()
    expect((await call('POST', '/api/spend-limits', ro, { userId: 'u', limits: [calls] })).status).toBe(403)
    expect((await call('PATCH', '/api/spend-limits/l1', ro, { limits: [{ ...calls, value: 9 }] })).status).toBe(403)
    expect((await call('DELETE', '/api/spend-limits/l1', ro)).status).toBe(403)
    expect(store.spendLimits).toEqual([limit('l1')])
  })
})

describe('CRUD', () => {
  it('creates, reads, updates and deletes, with an audit entry for each write', async () => {
    const h = full()
    const created = await call('POST', '/api/spend-limits', h, { userId: 'ann', modelId: 'oa/m1', limits: [calls] })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ userId: 'ann', modelId: 'oa/m1', limits: [calls] })
    const { id } = created.body

    store.usage = [rec()]
    const read = await call('GET', `/api/spend-limits/${id}`, h)
    expect(read.body).toMatchObject({ origin: 'limit', id, userEmail: 'ann@x.io', modelName: 'm1', orphan: false })
    expect(read.body.usage).toEqual([expect.objectContaining({ metric: 'calls', value: 5, current: 1, remaining: 4 })])

    const patched = await call('PATCH', `/api/spend-limits/${id}`, h, { modelId: null, limits: [{ ...calls, value: 9 }] })
    expect(patched.status).toBe(200)
    expect(patched.body.modelId).toBeUndefined()
    expect(patched.body.limits[0].value).toBe(9)

    expect((await call('DELETE', `/api/spend-limits/${id}`, h)).status).toBe(204)
    expect(store.spendLimits).toEqual([])
    expect(vi.mocked(logAudit).mock.calls.map(c => c[0].action)).toEqual(['spend-limit:create', 'spend-limit:update', 'spend-limit:delete'])
  })

  it('counts only successful calls of the named user, model and group subtree', async () => {
    store.spendGroups = [group('org', { routerIds: ['r1'] }), group('team', { parentId: 'org', routerIds: [] })]
    store.spendLimits = [limit('l1', { modelId: 'oa/m1', spendGroupId: 'org' })]
    store.usage = [rec(), rec({ userId: 'u' }), rec({ modelId: 'oa/m2' }), rec({ routerId: 'r2' }), rec({ outcome: 'error' }), rec({ userId: undefined })]
    const { body } = await call('GET', '/api/spend-limits', reader())
    expect(body[0]).toMatchObject({ spendGroupName: 'Group org' })
    expect(body[0].usage[0]).toMatchObject({ current: 1 })
  })

  it('empty list when nothing is configured', async () => {
    expect((await call('GET', '/api/spend-limits', reader())).body).toEqual([])
  })
})

describe('allowed target combinations', () => {
  const g = () => { store.spendGroups = [group('g1')] }
  it.each([
    [{ userId: 'ann' }, 201],
    [{ userId: 'ann', modelId: 'oa/m1' }, 201],
    [{ userId: 'ann', spendGroupId: 'g1' }, 201],
    [{ userId: 'ann', modelId: 'oa/m1', spendGroupId: 'g1' }, 201],
    [{ modelId: 'oa/m1', spendGroupId: 'g1' }, 201],
  ])('%o is accepted', async (targets, status) => {
    g()
    expect((await call('POST', '/api/spend-limits', full(), { ...targets, limits: [calls] })).status).toBe(status)
  })

  it.each([
    [{ modelId: 'oa/m1' }, 'modelId'],
    [{ spendGroupId: 'g1' }, 'spendGroupId'],
    [{}, 'userId'],
  ])('%o is 422 with the field and a message', async (targets, path) => {
    g()
    const r = await call('POST', '/api/spend-limits', full(), { ...targets, limits: [calls] })
    expect(r.status).toBe(422)
    expect(r.body.error).toBe('spend_limit_scope_invalid')
    expect(r.body.fields).toEqual([{ path, message: r.body.message }])
    expect(r.body.message.length).toBeGreaterThan(10)
  })

  it('PATCH cannot reduce a limit to a refused combination', async () => {
    store.spendLimits = [limit('l1', { modelId: 'oa/m1' })]
    expect((await call('PATCH', '/api/spend-limits/l1', full(), { userId: null })).status).toBe(422)
    expect(store.spendLimits[0].userId).toBe('ann')
  })
})

describe('errors', () => {
  it('409 on a duplicate triple, on create and on update; updating itself is fine', async () => {
    store.spendLimits = [limit('l1'), limit('l2', { modelId: 'oa/m1' })]
    const h = full()
    const dup = await call('POST', '/api/spend-limits', h, { userId: 'ann', limits: [calls] })
    expect(dup.status).toBe(409)
    expect(dup.body.error).toBe('spend_limit_duplicate')
    expect((await call('PATCH', '/api/spend-limits/l2', h, { modelId: null })).status).toBe(409)
    expect((await call('PATCH', '/api/spend-limits/l1', h, { userId: 'ann' })).status).toBe(200)
  })

  it('two concurrent creations of the same triple: one 201, one 409', async () => {
    const h = full()
    const both = await Promise.all([1, 2].map(() => call('POST', '/api/spend-limits', h, { userId: 'ann', limits: [calls] })))
    expect(both.map(r => r.status).sort()).toEqual([201, 409])
    expect(store.spendLimits).toHaveLength(1)
  })

  it('404 for an unknown user, model, group or limit', async () => {
    const h = full()
    const post = (b: object) => call('POST', '/api/spend-limits', h, { ...b, limits: [calls] })
    for (const [body, code] of [
      [{ userId: 'zz' }, 'user_not_found'],
      [{ userId: 'ann', modelId: 'zz' }, 'model_not_found'],
      [{ userId: 'ann', spendGroupId: 'zz' }, 'spend_group_not_found'],
    ] as const) {
      const r = await post(body)
      expect([r.status, r.body.error]).toEqual([404, code])
      expect(API_ERROR_CODES).toContain(code)
    }
    for (const r of [await call('GET', '/api/spend-limits/zz', h), await call('PATCH', '/api/spend-limits/zz', h, { limits: [calls] }), await call('DELETE', '/api/spend-limits/zz', h)]) {
      expect([r.status, r.body.error]).toEqual([404, 'spend_limit_not_found'])
    }
    for (const code of ['spend_limit_not_found', 'spend_limit_duplicate', 'spend_limit_scope_invalid']) expect(API_ERROR_CODES).toContain(code)
  })

  it('400 validation_failed', async () => {
    store.spendLimits = [limit('l1')]
    const h = full()
    for (const body of [
      { userId: 'ann' },
      { userId: 'ann', limits: [] },
      { userId: 'ann', limits: [{ ...calls, metric: 'provider_units' }] },
      { userId: 'ann', limits: [{ ...calls, windowType: 'session' }] },
      { userId: '', limits: [calls] },
    ]) {
      const r = await call('POST', '/api/spend-limits', h, body)
      expect([r.status, r.body.error]).toEqual([400, 'validation_failed'])
    }
    expect((await call('PATCH', '/api/spend-limits/l1', h, {})).status).toBe(400)
    const view = await call('GET', '/api/spend-limits?view=x', h)
    expect([view.status, view.body.fields[0].path]).toEqual([400, 'view'])
  })
})

describe('orphans', () => {
  it.each([
    ['user', { userId: 'gone' }],
    ['model', { userId: 'ann', modelId: 'gone' }],
    ['group', { userId: 'ann', spendGroupId: 'gone' }],
  ])('a limit on a deleted %s is flagged, measures nothing, and can still be edited and deleted', async (_n, targets) => {
    store.spendLimits = [limit('l1', targets)]
    store.usage = [rec()]
    const h = full()
    const { body } = await call('GET', '/api/spend-limits/l1', h)
    expect(body).toMatchObject({ orphan: true, usage: [] })
    expect((await call('PATCH', '/api/spend-limits/l1', h, { limits: [{ ...calls, value: 2 }] })).status).toBe(200)
    expect((await call('DELETE', '/api/spend-limits/l1', h)).status).toBe(204)
  })
})

describe('view=all', () => {
  beforeEach(() => {
    store.spendLimits = [limit('l1', { spendGroupId: 'g1' })]
    store.spendGroups = [group('g1', { routerIds: ['r1'] }), group('g2', { limits: [] })]
    store.instances = [
      instance('oa/m1', { limits: [{ ...calls, scope: 'global' }, { ...calls, value: 7 }] }),
      instance('oa/m2', { limits: [calls] }),
    ]
    store.usage = [rec(), rec({ routerId: 'r2', userId: 'u' })]
  })

  it('returns spend limits, group ceilings and global model limits, each with its usage', async () => {
    const { body } = await call('GET', '/api/spend-limits?view=all', full())
    expect(body.map((e: any) => [e.origin, e.id])).toEqual([['limit', 'l1'], ['group', 'g1'], ['model', 'oa/m1']])
    expect(body[1]).toMatchObject({ spendGroupId: 'g1', spendGroupName: 'Group g1', orphan: false, usage: [{ current: 1 }] })
    expect(body[2].limits).toEqual([{ ...calls, scope: 'global' }])
    expect(body[2]).toMatchObject({ modelId: 'oa/m1', modelName: 'm1', orphan: false, usage: [{ current: 2 }] })
  })

  it('without model:read the model entries are left out, with no error', async () => {
    const r = await call('GET', '/api/spend-limits?view=all', reader())
    expect(r.status).toBe(200)
    expect(r.body.map((e: any) => e.origin)).toEqual(['limit', 'group'])
  })

  it('filters by user, model and group; the plain list has spend limits only', async () => {
    const h = full()
    const ids = async (q: string) => (await call('GET', `/api/spend-limits?${q}`, h)).body.map((e: any) => e.id)
    expect(await ids('view=all&userId=ann')).toEqual(['l1'])
    expect(await ids('view=all&modelId=oa%2Fm1')).toEqual(['oa/m1'])
    expect(await ids('view=all&spendGroupId=g1')).toEqual(['l1', 'g1'])
    expect(await ids('userId=u')).toEqual([])
    expect(await ids('')).toEqual(['l1'])
  })
})

describe('affectedSpendLimits', () => {
  beforeEach(() => {
    store.spendGroups = [group('g1'), group('g2')]
    store.spendLimits = [limit('l1', { spendGroupId: 'g1', modelId: 'oa/m1' }), limit('l2')]
  })

  it('is counted on users, models and spend groups', async () => {
    const h = full()
    const by = (list: any[], id: string) => list.find(x => x.id === id).affectedSpendLimits
    const groups = (await call('GET', '/api/spend-groups', h)).body
    expect([by(groups, 'g1'), by(groups, 'g2')]).toEqual([1, 0])
    expect((await call('GET', '/api/spend-groups/g1', h)).body.affectedSpendLimits).toBe(1)
    const users = (await call('GET', '/api/users', h)).body
    expect([by(users, 'ann'), by(users, 'u')]).toEqual([2, 0])
    const models = (await call('GET', '/api/models', h)).body
    expect([by(models, 'oa/m1'), by(models, 'oa/m2')]).toEqual([1, 0])
    expect((await call('GET', '/api/models/oa%2Fm1', h)).body.affectedSpendLimits).toBe(1)
  })

  it('is absent without spend-groups:read', async () => {
    const h = as('model:read', 'user:read')
    expect((await call('GET', '/api/users', h)).body[0]).not.toHaveProperty('affectedSpendLimits')
    expect((await call('GET', '/api/models', h)).body[0]).not.toHaveProperty('affectedSpendLimits')
    expect((await call('GET', '/api/models/oa%2Fm1', h)).body).not.toHaveProperty('affectedSpendLimits')
  })

  it('deleting a group keeps its limits, which become orphans', async () => {
    const h = full()
    expect((await call('DELETE', '/api/spend-groups/g1', h)).status).toBe(204)
    expect(store.spendLimits).toHaveLength(2)
    expect((await call('GET', '/api/spend-limits/l1', h)).body.orphan).toBe(true)
  })
})
