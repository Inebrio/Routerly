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
    expect(r.body).toMatchObject({ error: 'spend_group_name_taken', message: 'A spend group named "team" already exists', params: { name: 'team' }, fields: [{ path: 'name' }] })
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

describe('GET /api/spend-groups/:id/dashboard (ROUT-1394)', () => {
  // Half of March gone: monthly elapsed fraction 15/31.
  const NOW = new Date('2026-03-16T00:00:00Z')
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  let n = 0
  const rec = (routerId: string, cost: number | null = 1, over: Record<string, any> = {}) => ({
    id: `u${n++}`, timestamp: '2026-03-10T10:00:00.000Z', routerId, modelId: 'm1', inputTokens: 10, outputTokens: 5, cost,
    latencyMs: 1, outcome: 'success', callType: 'completion', modelResolved: true, ...over,
  })
  const monthly = (value: number, over: Record<string, any> = {}) => ({ metric: 'cost', windowType: 'period', period: 'monthly', value, ...over })
  const reader = () => as('spend-groups:read', 'report:read')
  const get = (id: string, h: Record<string, string>, q = '') => call('GET', `/api/spend-groups/${id}/dashboard${q}`, h)

  it('ends the series on the block figure, the same as the list', async () => {
    store.spendGroups = [group('g1', { routerIds: ['r1'], limits: [monthly(100)] })]
    store.usage = [rec('r1', 2), rec('r1', 3.5), rec('r1', 9, { outcome: 'error' }), rec('r1', 4, { timestamp: '2026-02-20T00:00:00.000Z' }), rec('r2', 8)]
    const { status, body } = await get('g1', reader())
    const list = await call('GET', '/api/spend-groups', reader())
    expect(status).toBe(200)
    expect(body.limits[0]).toMatchObject({ index: 0, kind: 'fixed', metric: 'cost', value: 100, current: 5.5, remaining: 94.5, windowStart: '2026-03-01T00:00:00.000Z', resetsAt: '2026-04-01T00:00:00.000Z', usedFraction: 0.055, calls: 2 })
    expect(list.body[0].usage[0].current).toBe(5.5)
    expect(body.series).toMatchObject({ metric: 'cost', bucket: 'day', limitValue: 100 })
    expect(body.series.points.at(-1)).toEqual({ at: NOW.toISOString(), value: 5.5 })
    expect(body.selectedLimit).toBe(0)
    expect(body.window).toEqual({ since: '2026-03-01T00:00:00.000Z', until: '2026-04-01T00:00:00.000Z' })
    expect(body.group).toEqual({ id: 'g1', name: 'g1', path: ['g1'], routerIds: ['r1'], childIds: [] })
    expect(body.totals).toMatchObject({ calls: 3, errors: 1, cost: 5.5 })
    expect(body.breakdown.byRouter).toEqual([expect.objectContaining({ key: 'r1', label: 'One', calls: 3, cost: 5.5, share: 1 })])
    expect(body.scoped).toBe(false)
  })

  it('counts a subtree once and byGroup adds up to the total', async () => {
    store.spendGroups = [
      group('org', { routerIds: ['r1'], limits: [monthly(100)] }),
      group('team', { routerIds: ['r2'], parentId: 'org' }),
    ]
    store.usage = [rec('r1', 1), rec('r2', 3)]
    const { body } = await get('org', reader())
    expect(body.limits[0].current).toBe(4)
    expect(body.totals.cost).toBe(4)
    expect(body.group.childIds).toEqual(['team'])
    expect(body.breakdown.byGroup).toEqual([
      expect.objectContaining({ key: 'team', label: 'team', cost: 3, share: 0.75 }),
      expect.objectContaining({ key: 'org', label: 'org', direct: true, cost: 1, share: 0.25 }),
    ])
    expect((await get('team', reader())).body.group.path).toEqual(['org', 'team'])
  })

  it('gives the pace of every limit and the projection of the selected one', async () => {
    const calls = (value: number) => ({ metric: 'calls', windowType: 'period', period: 'monthly', value })
    store.spendGroups = [group('g1', { routerIds: ['r1'], limits: [
      calls(100), calls(8), calls(5), { metric: 'calls', windowType: 'rolling', rollingAmount: 30, rollingUnit: 'day', value: 100 },
      { metric: 'calls', windowType: 'session', sessionHours: 5, value: 100 },
    ] })]
    store.usage = [1, 2, 3, 4, 5].map(() => rec('r1'))
    const { body } = await get('g1', reader())
    expect(body.limits.map((l: any) => [l.pace.status, l.pace.reason])).toEqual([
      ['on_track', undefined], ['over_pace', undefined], ['reached', undefined], ['unknown', 'rolling_window'], ['unknown', 'no_active_session'],
    ])
    expect(body.limits[1].pace.exhaustsAt).toBe('2026-03-25T00:00:00.000Z')
    expect(body.series.projection).toEqual({ at: '2026-04-01T00:00:00.000Z', value: body.limits[0].pace.projected })
    const over = await get('g1', reader(), '?limit=1')
    expect(over.body.selectedLimit).toBe(1)
    expect(over.body.series.limitValue).toBe(8)
    const rolling = await get('g1', reader(), '?limit=3')
    expect(rolling.body.series.projection).toBeNull()
    expect(rolling.body.series.points.at(-1).value).toBe(rolling.body.limits[3].current)
    const idle = await get('g1', reader(), '?limit=4')
    expect(idle.body.window).toBeNull()
    expect(idle.body.series.points).toEqual([])
    expect(idle.body.totals.calls).toBe(0)
  })

  it('keeps an unknown cost unknown and answers 200 for an empty group', async () => {
    store.spendGroups = [group('g1', { routerIds: ['r1'], limits: [monthly(10)] }), group('empty', { limits: [] })]
    store.usage = [rec('r1', null)]
    const { body } = await get('g1', reader())
    expect(body.totals).toMatchObject({ cost: null, unpricedCalls: 1 })
    expect(body.breakdown.byRouter[0]).toMatchObject({ cost: null, unpricedCalls: 1, share: null })
    const empty = await get('empty', reader())
    expect(empty.status).toBe(200)
    expect(empty.body).toMatchObject({ limits: [], selectedLimit: null, group: { routerIds: [], childIds: [] }, totals: { calls: 0 } })
    expect(empty.body.breakdown).toEqual({ byRouter: [], byModel: [], byToken: [], byGroup: [] })
  })

  it('names models and tokens and marks the deleted ones', async () => {
    store.routers![0].tokens = [{ id: 't1', token: 'secret', tokenSnippet: 'sk-rt-abc', labels: ['CI'], createdAt: '' }]
    store.experiments = [{ id: 'e', tokens: [{ id: 't2', tokenSnippet: 'sk-ex-def', createdAt: '' }] }]
    store.instances = [{ id: 'm1', connectionId: 'c' }]
    store.spendGroups = [group('g1', { routerIds: ['r1'], limits: [monthly(100)] })]
    store.usage = [rec('r1', 1, { tokenId: 't1' }), rec('r1', 1, { tokenId: 't2' }), rec('r1', 1, { tokenId: 'gone', modelId: 'old' }), rec('r1', 1)]
    const { body } = await get('g1', reader())
    const byKey = (rows: any[]) => Object.fromEntries(rows.map(r => [String(r.key), [r.label, r.deleted ?? false]]))
    expect(byKey(body.breakdown.byToken)).toEqual({ t1: ['CI', false], t2: ['sk-ex-def', false], gone: [undefined, true], null: [undefined, false] })
    expect(byKey(body.breakdown.byModel)).toEqual({ m1: ['m1', false], old: ['old', true] })
    expect(JSON.stringify(body)).not.toContain('secret')
  })

  it('takes from/to only for a group without limits', async () => {
    store.spendGroups = [group('free', { routerIds: ['r1'], limits: [] }), group('capped', { limits: [monthly(10)] })]
    store.usage = [rec('r1', 2), rec('r1', 5, { timestamp: '2026-02-10T00:00:00.000Z' })]
    const month = await get('free', reader())
    expect(month.body.window).toEqual({ since: '2026-03-01T00:00:00.000Z', until: NOW.toISOString() })
    expect(month.body.series).toMatchObject({ metric: 'cost', limitValue: null, projection: null })
    expect(month.body.series.points.at(-1).value).toBe(2)
    const feb = await get('free', reader(), '?from=2026-02-01&to=2026-02-28')
    expect(feb.body.totals.cost).toBe(5)
    expect(feb.body.series.points.at(-1).value).toBe(5)
    for (const [id, q] of [
      ['capped', '?from=2026-02-01&to=2026-02-28'], ['capped', '?limit=1'], ['capped', '?limit=-1'], ['capped', '?limit=x'], ['free', '?limit=0'],
      ['free', '?from=2026-02-01'], ['free', '?from=nope&to=2026-02-28'], ['free', '?from=2026-03-02&to=2026-03-01'],
    ] as const) {
      const res = await get(id, reader(), q)
      expect([q, res.status, res.body.error]).toEqual([q, 400, 'validation_failed'])
      expect(res.body.fields.length).toBeGreaterThan(0)
    }
    const missing = await get('nope', reader())
    expect([missing.status, missing.body.error]).toEqual([404, 'spend_group_not_found'])
  })

  it('answers 500 usage_read_failed, never zeros, when usage cannot be read', async () => {
    const { readConfig } = await import('../config/loader.js')
    const real = vi.mocked(readConfig).getMockImplementation()!
    vi.mocked(readConfig).mockImplementation(async (k: any) => { if (k === 'usage') throw new Error('disk'); return real(k) })
    store.spendGroups = [group('g1')]
    const res = await get('g1', reader())
    vi.mocked(readConfig).mockImplementation(real)
    expect([res.status, res.body.error]).toEqual([500, 'usage_read_failed'])
    expect(res.body.limits).toBeUndefined()
  })

  it('needs spend-groups:read; per-token rows also need report:read', async () => {
    store.spendGroups = [group('g1')]
    const denied = await get('g1', as('report:read', 'spend-groups:manage'))
    expect([denied.status, denied.body.error]).toEqual([403, 'forbidden'])
    const noReport = await get('g1', as('spend-groups:read'))
    expect(noReport.status).toBe(200)
    expect(noReport.body.breakdown.byToken).toBeUndefined()
    expect(noReport.body.breakdown.byTokenRequires).toBe('report:read')
    for (const role of ['admin', 'operator', 'viewer']) {
      const h = as()
      store.users![0].roleId = role
      store.roles = []
      const res = await get('g1', h)
      expect([role, res.status, Array.isArray(res.body.breakdown?.byToken)]).toEqual([role, 200, true])
    }
  })

  it('restricts the breakdowns of a router-scoped user, not the group consumption', async () => {
    store.spendGroups = [group('g1', { routerIds: ['r1', 'r2'], limits: [monthly(10)] })]
    store.usage = [rec('r1', 1), rec('r2', 3)]
    const h = reader()
    store.users![0].routerIds = ['r1']
    const { body } = await get('g1', h)
    expect(body.scoped).toBe(true)
    expect(body.limits[0].current).toBe(4)
    expect(body.series.points.at(-1).value).toBe(4)
    expect(body.totals.cost).toBe(1)
    expect(body.group.routerIds).toEqual(['r1'])
    expect(body.breakdown.byRouter.map((r: any) => r.key)).toEqual(['r1'])
    expect(JSON.stringify(body)).not.toContain('"r2"')
    // Without a limit there is no figure of the group to show: the series is the scoped one too.
    store.spendGroups = [group('g1', { routerIds: ['r1', 'r2'], limits: [] })]
    expect((await get('g1', h)).body.series.points.at(-1).value).toBe(1)
  })
})
