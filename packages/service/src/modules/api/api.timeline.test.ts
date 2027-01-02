import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn() }))
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn(),
  generateRawToken: vi.fn(() => 'raw-refresh-token-xxxx'),
}))
vi.mock('../notifications/sender.js', () => ({ sendTestNotification: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() }
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({
  default: { hash: vi.fn(async (p: string) => `hashed:${p}`), compare: vi.fn() },
}))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn() }))
vi.mock('uuid', () => ({ v4: vi.fn(() => 'test-uuid-1234') }))

import { apiRoutes } from './api.js'
import { readConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'
import { readActivity } from '../usage/activity.js'
import { listOpenTraces } from '../trace/store.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockVerifyToken = vi.mocked(verifyToken)
const mockReadActivity = vi.mocked(readActivity)

afterEach(() => vi.clearAllMocks())

const adminUser: any = {
  id: 'admin-id', email: 'admin@example.com',
  passwordHash: '$2b$12$hashed', roleId: 'admin', routerIds: [],
}

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

function adminAuthHeaders() {
  return { authorization: 'Bearer valid-jwt-token' }
}

function setupAdminAuth() {
  mockVerifyToken.mockReturnValue({ sub: 'admin-id' } as any)
  mockReadConfig.mockImplementation(async (type: string) => {
    if (type === 'users') return [adminUser]
    if (type === 'roles') return []
    return []
  })
}

function makeRecord(overrides: Record<string, any> = {}) {
  return {
    id: `rec-${Math.random()}`,
    timestamp: '2024-06-01T10:00:00.000Z',
    routerId: 'p1',
    modelId: 'm1',
    inputTokens: 100,
    outputTokens: 50,
    cost: 0.01,
    outcome: 'success',
    callType: 'completion',
    latencyMs: 200,
    ...overrides,
  }
}


const T = (s: string) => `2024-01-01T10:00:${s}.000Z`

function setupData(usage: any[], activity: any[] = [], experiments: any[] = []) {
  setupAdminAuth()
  mockReadConfig.mockImplementation(async (t: string) => {
    if (t === 'users') return [adminUser]
    if (t === 'roles') return []
    if (t === 'usage') return usage
    if (t === 'experiments') return experiments
    return []
  })
  mockReadActivity.mockResolvedValue(activity)
}

const get = async (url: string) => {
  const app = await buildApp()
  const res = await app.inject({ method: 'GET', url, headers: adminAuthHeaders() })
  await app.close()
  return res
}

const fallbackUsage = () => [
  makeRecord({ id: 'rt', traceId: 'tr1', callType: 'routing', timestamp: T('01'), cost: 0.002 }),
  makeRecord({ id: 'a1', traceId: 'tr1', timestamp: T('02'), outcome: 'error', cost: 0, errorMessage: 'boom',
    trace: [{ panel: 'p', message: 'm', details: { a: 1 }, content: { prompt: 'SECRET' } }] }),
  makeRecord({ id: 'a2', traceId: 'tr1', timestamp: T('03'), cost: 0.05, tokenId: 'tk1', sessionId: 's1' }),
  makeRecord({ id: 'solo', timestamp: T('04'), cost: null, routerId: 'p2', endUserId: 'eu1' }),
]

describe('GET /api/timeline', () => {
  it('returns 403 for a user without report:read', async () => {
    mockVerifyToken.mockReturnValue({ sub: 'np' } as any)
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'np', email: 'np@example.com', passwordHash: 'h', roleId: 'noperm', routerIds: [] }]
      if (t === 'roles') return [{ id: 'noperm', name: 'NoPerm', permissions: [] }]
      return []
    })
    const res = await get('/api/timeline')
    expect(res.statusCode).toBe(403)
    expect(mockReadActivity).not.toHaveBeenCalled()
  })

  it('returns 200 for report:read and puts a fallback request in ONE group (AC1)', async () => {
    setupData(fallbackUsage())
    const res = await get('/api/timeline?period=all')
    expect(res.statusCode).toBe(200)
    const { groups } = res.json()
    const g = groups.find((x: any) => x.id === 'tr1')
    expect(g.events.map((e: any) => [e.recordId, e.kind, e.attempt, e.final])).toEqual([
      ['rt', 'routing', undefined, undefined], ['a1', 'attempt', 1, undefined], ['a2', 'attempt', 2, true],
    ])
    expect(g).toMatchObject({ fallback: true, attempts: 2, outcome: 'success', correlated: true })
    expect(groups).toHaveLength(2)
  })

  it('totals.cost equals /api/usage summary.totalCost for the same filters (AC5)', async () => {
    const usage = fallbackUsage()
    setupData(usage, [{ id: 'ac', timestamp: T('05'), kind: 'mcp', outcome: 'success', durationMs: 3, name: 'x' }])
    for (const q of ['period=all', 'period=all&routerId=p1', 'period=all&tokenIds=tk1', 'period=all&sessionId=s1']) {
      const t = (await get(`/api/timeline?${q}`)).json()
      const u = (await get(`/api/usage?${q}`)).json()
      expect(t.totals.cost).toBeCloseTo(u.summary.totalCost, 10)
    }
  })

  it('experimentIds keeps only the requests of that experiment and drops activity events (ROUT-1021)', async () => {
    const usage = fallbackUsage().map((r: any) => (r.id === 'a1' || r.id === 'a2' ? { ...r, experimentId: 'e1' } : r))
    setupData(usage, [{ id: 'ac', timestamp: T('05'), kind: 'mcp', outcome: 'success', durationMs: 3, name: 'x' }])
    const t = (await get('/api/timeline?period=all&experimentIds=e1')).json()
    expect(t.groups.map((g: any) => g.id)).toEqual(['tr1'])
    expect(t.inFlight).toEqual([])
    expect((await get('/api/timeline?period=all&experimentIds=nope')).json().groups).toEqual([])
  })

  it('experimentIds also keeps the calls on the experiment token left without experimentId (ROUT-1021)', async () => {
    const usage = fallbackUsage().map((r: any) => (r.id === 'solo' ? { ...r, tokenId: 'xt1' } : r))
    setupData(usage, [], [{ id: 'e1', name: 'E1', tokens: [{ id: 'xt1' }] }])
    const t = (await get('/api/timeline?period=all&experimentIds=e1')).json()
    expect(t.groups.map((g: any) => g.records?.[0]?.id ?? g.events?.[0]?.recordId)).toEqual(['solo'])
    // tk1 is a router token: never part of an experiment.
    expect((await get('/api/timeline?period=all&experimentIds=e1&tokenIds=tk1')).json().groups).toEqual([])
  })

  it('names the experiment of a call left with only its token, with or without the filter, so the list can mark it (ROUT-1022)', async () => {
    const usage = fallbackUsage().map((r: any) => (r.id === 'solo' ? { ...r, tokenId: 'xt1' } : r))
    setupData(usage, [], [{ id: 'e1', name: 'E1', tokens: [{ id: 'xt1' }] }])
    for (const q of ['', '&experimentIds=e1']) {
      const g = (await get(`/api/timeline?period=all${q}`)).json().groups.find((x: any) => x.id === 'solo')
      expect(g.experimentId).toBe('e1')
      expect(g).not.toHaveProperty('experimentVariantId')
    }
    expect((await get('/api/timeline/solo')).json().experimentId).toBe('e1')
    expect((await get('/api/timeline?period=all')).json().groups.find((x: any) => x.id === 'tr1')).not.toHaveProperty('experimentId')
  })

  it('unknown cost is null, never 0 (AC4)', async () => {
    setupData(fallbackUsage())
    const g = (await get('/api/timeline?period=all')).json().groups.find((x: any) => x.id === 'solo')
    expect(g.cost).toBeNull()
    expect(g.events[0].cost).toBeNull()
  })

  it('a failed call at cost 0 and a successful one with no price: the entry cost is unknown, in the list and the detail (RLY-774)', async () => {
    setupData([
      makeRecord({ id: 'f1', traceId: 'tr9', timestamp: T('01'), outcome: 'error', cost: 0, errorMessage: 'boom' }),
      makeRecord({ id: 'f2', traceId: 'tr9', timestamp: T('02'), cost: null }),
    ])
    const fromList = (await get('/api/timeline?period=all')).json().groups.find((x: any) => x.id === 'tr9')
    const detail = (await get('/api/timeline/tr9')).json()
    for (const g of [fromList, detail]) {
      expect(g).toMatchObject({ cost: null, unknownCostCalls: 1, unpricedCalls: 1, unknownTokenCalls: 0 })
    }
  })

  it('unknown cost reads null in both totals, not 0, and the two stay aligned (ROUT-778, ex ROUT-746)', async () => {
    setupData([makeRecord({ id: 'u1', timestamp: T('01'), cost: null }), makeRecord({ id: 'u2', timestamp: T('02'), cost: null, outcome: 'error' })])
    const t = (await get('/api/timeline?period=all')).json()
    const u = (await get('/api/usage?period=all')).json()
    expect(t.totals.cost).toBeNull()
    expect(u.summary.totalCost).toBeNull()
    expect(u.summary.completionCost).toBeNull()
    expect(Object.values(u.byModel).map((m: any) => m.cost)).toEqual([null])
    expect(u.summary.unpricedCalls).toBe(1)
    expect(t.totals.unpricedCalls).toBe(1)
    // No routing decision in the window: a known zero, not unknown.

    expect(u.summary.routingCalls).toBe(0)
    expect(u.summary.routingCost).toBe(0)
  })

  it('a partial total sums the known costs and counts the unpriced calls, in both endpoints (ROUT-778)', async () => {
    setupData([makeRecord({ id: 'k', timestamp: T('01'), cost: 0.5 }), makeRecord({ id: 'n', timestamp: T('02'), cost: null })])
    const t = (await get('/api/timeline?period=all')).json()
    const u = (await get('/api/usage?period=all')).json()
    expect(u.summary.totalCost).toBeCloseTo(0.5, 10)
    expect(t.totals.cost).toBeCloseTo(0.5, 10)
    expect(u.summary.unpricedCalls).toBe(1)
    expect(t.totals.unpricedCalls).toBe(1)
  })

  it('records with no token count are counted apart in summary and byModel, not summed as 0 (ROUT-663)', async () => {
    setupData([
      makeRecord({ id: 'w1', timestamp: T('01'), modelId: 'web', inputTokens: 0, outputTokens: 0, tokensUnknown: true }),
      makeRecord({ id: 'w2', timestamp: T('02'), modelId: 'web', inputTokens: 0, outputTokens: 0, tokensUnknown: true }),
      makeRecord({ id: 'm1', timestamp: T('03'), modelId: 'api', inputTokens: 10, outputTokens: 4 }),
    ])
    const u = (await get('/api/usage?period=all')).json()
    expect(u.summary.unknownTokenCalls).toBe(2)
    expect(u.byModel.web.unknownTokenCalls).toBe(2)
    expect(u.byModel.web.calls).toBe(2)
    expect(u.byModel.api.unknownTokenCalls).toBe(0)
    expect(u.byModel.api.inputTokens).toBe(10)
    const events = (await get('/api/timeline?period=all')).json().groups.flatMap((g: any) => g.events)
    expect(events.find((e: any) => e.id === 'w1').tokensUnknown).toBe(true)
    expect(events.find((e: any) => e.id === 'm1').tokensUnknown).toBeUndefined()
  })

  it('a call with no token count is excluded from the cost for that cause, not as unpriced, in both endpoints (ROUT-663)', async () => {
    setupData([
      makeRecord({ id: 'w1', timestamp: T('01'), modelId: 'web', inputTokens: 0, outputTokens: 0, tokensUnknown: true, cost: null }),
      makeRecord({ id: 'n', timestamp: T('02'), cost: null }),
      makeRecord({ id: 'k', timestamp: T('03'), cost: 0.5 }),
    ])
    const t = (await get('/api/timeline?period=all')).json()
    const u = (await get('/api/usage?period=all')).json()
    expect(u.summary.totalCost).toBeCloseTo(0.5, 10)
    expect(u.summary.unpricedCalls).toBe(1)
    expect(u.summary.unknownTokenCalls).toBe(1)
    expect(t.totals.unpricedCalls).toBe(1)
    expect(t.totals.unknownTokenCalls).toBe(1)
  })

  it('merges activity events (mcp, proxy) as single uncorrelated groups (AC2)', async () => {
    setupData([], [
      { id: 'm1', timestamp: T('01'), kind: 'mcp', outcome: 'success', durationMs: 5, name: 'list_routers', userId: 'u1' },
      { id: 'p1', timestamp: T('02'), kind: 'proxy', outcome: 'success', durationMs: 7, name: 'GET /v1/models', status: 200, routerId: 'r9', tokenId: 'tk9' },
    ])
    const { groups, totals } = (await get('/api/timeline?period=all')).json()
    expect(groups.map((g: any) => [g.events[0].kind, g.events[0].name, g.correlated])).toEqual([
      ['proxy', 'GET /v1/models', false], ['mcp', 'list_routers', false],
    ])
    expect(totals).toMatchObject({ groups: 2, events: 2, eventsByKind: { mcp: 1, proxy: 1 } })
  })

  it('filters by routerId, tokenId, kind, outcome and session/end-user (AC6)', async () => {
    const act = [{ id: 'p1', timestamp: T('06'), kind: 'proxy', outcome: 'error', durationMs: 7, name: 'GET /v1/models', status: 502, routerId: 'p1', tokenId: 'tk1' }]
    setupData(fallbackUsage(), act)
    const ids = async (q: string) => (await get(`/api/timeline?period=all&${q}`)).json().groups.map((g: any) => g.id)
    expect(await ids('routerId=p2')).toEqual(['solo'])
    expect(await ids('routerIds=p2')).toEqual(['solo'])
    expect((await ids('routerIds=p1,p2')).sort()).toEqual(['p1', 'solo', 'tr1'])
    expect(await ids('tokenId=tk1')).toEqual(['p1', 'tr1'])
    expect(await ids('kind=routing')).toEqual(['tr1'])
    expect(await ids('kind=proxy')).toEqual(['p1'])
    expect(await ids('outcome=error')).toEqual(['p1'])
    expect(await ids('sessionId=s1')).toEqual(['tr1'])
    expect(await ids('endUserId=eu1')).toEqual(['solo'])
  })

  it('applies the period window like /api/usage: custom from/to', async () => {
    setupData([makeRecord({ id: 'in', timestamp: '2024-06-01T10:00:00.000Z' }), makeRecord({ id: 'out', timestamp: '2023-01-01T10:00:00.000Z' })])
    const res = await get('/api/timeline?period=custom&from=2024-06-01&to=2024-06-01')
    expect(res.json().groups.map((g: any) => g.id)).toEqual(['in'])
  })

  it('rejects an unknown kind or outcome with 400', async () => {
    setupData([])
    const kind = await get('/api/timeline?kind=nope')
    expect(kind.statusCode).toBe(400)
    expect(kind.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'kind' }] })
    expect(kind.json().message).toContain('compaction')
    const outcome = await get('/api/timeline?outcome=nope')
    expect(outcome.statusCode).toBe(400)
    expect(outcome.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'outcome' }] })
  })

  it('paginates groups', async () => {
    setupData(Array.from({ length: 5 }, (_, i) => makeRecord({ id: `r${i}`, timestamp: T(`0${i}`) })))
    const r = (await get('/api/timeline?period=all&pageSize=2&page=2')).json()
    expect(r.groups).toHaveLength(2)
    expect(r.pagination).toEqual({ page: 2, pageSize: 2, totalRecords: 5, totalPages: 3 })
    expect(r.totals.groups).toBe(5)
  })
})

describe('forwardedUnread (RLY-703)', () => {
  const usage = () => [makeRecord({ id: 'u', traceId: 'tru', forwardedUnread: 'token_input', timestamp: T('01') })]
  const activity = [{ id: 'act', timestamp: T('02'), kind: 'proxy', outcome: 'success', durationMs: 5, routerId: 'p1', name: 'POST /v1/files', forwardedUnread: 'path_not_supported' }]
  const URLS = ['/api/usage?period=all', '/api/usage/u', '/api/timeline?period=all', '/api/timeline/tru', '/api/timeline/act']

  it('leaves on the usage and timeline routes, for records and activity events', async () => {
    setupData(usage(), activity)
    const [list, one, timeline, entry, proxy] = await Promise.all(URLS.map(async (u) => (await get(u)).json()))
    expect(list.records[0].forwardedUnread).toBe('token_input')
    expect(one.forwardedUnread).toBe('token_input')
    expect(one.summary.response.forwardedUnread).toBe('token_input')
    expect(timeline.groups.map((g: any) => g.events[0].forwardedUnread)).toEqual(['path_not_supported', 'token_input'])
    expect(entry.events[0].forwardedUnread).toBe('token_input')
    expect(proxy.events[0].forwardedUnread).toBe('path_not_supported')
  })

  it('is absent, never false, on a call that was not marked', async () => {
    setupData([makeRecord({ id: 'u', traceId: 'tru' })])
    expect((await get('/api/usage/u')).json()).not.toHaveProperty('forwardedUnread')
    expect((await get('/api/timeline/tru')).json().events[0]).not.toHaveProperty('forwardedUnread')
  })

  it.each(URLS)('%s is 403 without report:read', async (url) => {
    mockVerifyToken.mockReturnValue({ sub: 'np' } as any)
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'np', email: 'np@example.com', passwordHash: 'h', roleId: 'noperm', routerIds: [] }]
      if (t === 'roles') return [{ id: 'noperm', name: 'NoPerm', permissions: [] }]
      return t === 'usage' ? usage() : []
    })
    const res = await get(url)
    expect(res.statusCode).toBe(403)
    expect(res.body).not.toContain('token_input')
  })
})

describe('quotaFallback on the timeline (ROUT-1066)', () => {
  const quotaUsage = () => [
    makeRecord({ id: 'q1', traceId: 'trq', timestamp: T('01'), outcome: 'error', cost: 0 }),
    makeRecord({ id: 'q2', traceId: 'trq', timestamp: T('02'), modelId: 'm2',
      trace: [{ panel: 'router-response', message: 'router:fallback', details: { action: 'next', model: 'm1', quotaModel: true } }] }),
    makeRecord({ id: 'plain', traceId: 'trp', timestamp: T('03') }),
  ]
  // A built-in role keeps its real permissions; `permissions` only defines a custom one.
  const asRole = (roleId: string, permissions: string[] = []) => {
    mockVerifyToken.mockReturnValue({ sub: 'u' } as any)
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'u', email: 'u@example.com', passwordHash: 'h', roleId, routerIds: [] }]
      if (t === 'roles') return [{ id: roleId, name: roleId, permissions }]
      if (t === 'usage') return quotaUsage()
      return []
    })
    mockReadActivity.mockResolvedValue([])
  }

  it.each(['admin', 'operator', 'viewer'])('is on the list and on the entry for %s, absent on the other requests', async (roleId) => {
    asRole(roleId)
    const list = await get('/api/timeline?period=all')
    expect(list.statusCode).toBe(200)
    const groups = list.json().groups
    expect(groups.find((g: any) => g.id === 'trq')).toMatchObject({ quotaFallback: true, outcome: 'success' })
    expect(groups.find((g: any) => g.id === 'trp')).not.toHaveProperty('quotaFallback')
    expect((await get('/api/timeline/trq')).json().quotaFallback).toBe(true)
  })

  it('403 without report:read on the list and on the entry, with nothing of the request in the answer', async () => {
    asRole('noreport', ['model:read'])
    for (const url of ['/api/timeline?period=all', '/api/timeline/trq']) {
      const res = await get(url)
      expect(res.statusCode).toBe(403)
      expect(res.body).not.toContain('quotaFallback')
    }
  })
})

describe('GET /api/timeline/:id', () => {
  it('returns 403 for a user without report:read', async () => {
    mockVerifyToken.mockReturnValue({ sub: 'np' } as any)
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'np', email: 'np@example.com', passwordHash: 'h', roleId: 'noperm', routerIds: [] }]
      if (t === 'roles') return [{ id: 'noperm', name: 'NoPerm', permissions: [] }]
      return []
    })
    expect((await get('/api/timeline/tr1')).statusCode).toBe(403)
  })

  it('returns the group with trace entries per event and strips prompt/response content (AC7)', async () => {
    setupData(fallbackUsage())
    const res = await get('/api/timeline/tr1')
    expect(res.statusCode).toBe(200)
    const g = res.json()
    expect(g.events).toHaveLength(3)
    const failed = g.events.find((e: any) => e.recordId === 'a1')
    expect(failed.trace).toEqual([{ panel: 'p', message: 'm', details: { a: 1 } }])
    expect(failed.errorMessage).toBe('boom')
    expect(res.body).not.toContain('SECRET')
  })

  it('carries the recap of the whole request; the list does not (ROUT-992)', async () => {
    setupData(fallbackUsage())
    expect((await get('/api/timeline/tr1')).json().summary).toEqual({
      calls: 3, succeeded: 2, failed: 1, blocked: 0, models: ['m1'],
      tokens: { calls: 3, inputTokens: 300, cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 150, unknownTokenCalls: 0 },
      unpricedCalls: 0, subscriptionCalls: 0, subscriptionOnly: false,
    })
    expect((await get('/api/timeline?period=all')).json().groups[0]).not.toHaveProperty('summary')
  })

  it('resolves an uncorrelated record and an activity event by id', async () => {
    setupData(fallbackUsage(), [{ id: 'm1', timestamp: T('01'), kind: 'mcp', outcome: 'success', durationMs: 5, name: 'list_routers' }])
    expect((await get('/api/timeline/solo')).json()).toMatchObject({ id: 'solo', correlated: false })
    expect((await get('/api/timeline/m1')).json().events[0]).toMatchObject({ kind: 'mcp', name: 'list_routers' })
  })

  // A forwarded path that is not a model call, stopped by the security checks (RLY-636).
  it('says why a proxy route was blocked, with its trace only on the entry, without captured text', async () => {
    setupData([], [{
      id: 'p1', timestamp: T('01'), kind: 'proxy', outcome: 'blocked', durationMs: 5, name: 'POST /v1/files', status: 422,
      routerId: 'p1', blockedBy: 'security_unreadable_format',
      trace: [{ panel: 'request', message: 'passthrough:unreadable', details: { reason: 'path_not_supported' }, content: { prompt: 'SECRET' } }],
    }])
    const list = (await get('/api/timeline?period=all&outcome=blocked')).json().groups
    expect(list[0].events[0]).toMatchObject({ kind: 'proxy', blockedBy: 'security_unreadable_format' })
    expect(list[0].events[0].trace).toBeUndefined()
    const res = await get('/api/timeline/p1')
    expect(res.json().events[0].trace.map((e: any) => e.message)).toEqual(['passthrough:unreadable'])
    expect(res.body).not.toContain('SECRET')
  })

  it('returns 404 for an unknown id', async () => {
    setupData(fallbackUsage())
    const res = await get('/api/timeline/nope')
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ error: 'timeline_entry_not_found', message: expect.any(String) })
  })

  it('a stream cut by the client stays a success and says so (ROUT-563)', async () => {
    setupData([makeRecord({ id: 'cut', traceId: 'trc', clientAborted: true }), makeRecord({ id: 'ok', traceId: 'tro' })])
    const groups = (await get('/api/timeline?period=all')).json().groups
    expect(groups.find((g: any) => g.id === 'trc')).toMatchObject({ outcome: 'success', clientAborted: true })
    expect(groups.find((g: any) => g.id === 'tro')).not.toHaveProperty('clientAborted')
  })

  it('lists in-flight requests first, scoped like the records, and drops them on outcome/kind (ROUT-846)', async () => {
    setupData([makeRecord({ id: 'done', traceId: 'trd' })])
    vi.mocked(listOpenTraces).mockImplementation(() => [
      { traceId: 'a', routerId: 'p1', startedAt: Date.now(), entries: [{ panel: 'request', message: 'model:request', details: { modelId: 'm1' } }], caller: { tokenId: 'tok1' } },
      { traceId: 'b', routerId: 'p2', startedAt: Date.now(), entries: [] },
    ] as any)
    const body = (await get('/api/timeline?period=all&routerIds=p1')).json()
    expect(body.inFlight.map((f: any) => f.traceId)).toEqual(['a'])
    expect(body.inFlight[0]).toMatchObject({ modelId: 'm1', attempts: 1, stage: 'model:request' })
    expect(body.totals.groups).toBe(1)
    expect((await get('/api/timeline?period=all&outcome=success')).json().inFlight).toEqual([])
    expect((await get('/api/timeline?period=all&kind=attempt')).json().inFlight).toEqual([])
    expect((await get('/api/timeline?period=all&modelIds=zzz')).json().inFlight).toEqual([])
    expect((await get('/api/timeline?period=all&tokenIds=tok1')).json().inFlight.map((f: any) => f.traceId)).toEqual(['a'])
    vi.mocked(listOpenTraces).mockImplementation(() => [])
  })

  it('filters requests by model, request type and tag (ROUT-846)', async () => {
    setupData([
      makeRecord({ id: 'r1', traceId: 't1', modelId: 'm1', tags: { customer: 'acme' } }),
      makeRecord({ id: 'r2', traceId: 't2', modelId: 'm2', requestType: 'embeddings' }),
    ])
    const ids = async (q: string) => (await get(`/api/timeline?period=all&${q}`)).json().groups.map((g: any) => g.id)
    expect(await ids('modelIds=m2')).toEqual(['t2'])
    expect(await ids('requestType=embeddings')).toEqual(['t2'])
    expect(await ids('requestType=chat')).toEqual(['t1'])
    expect(await ids('tag[customer]=acme')).toEqual(['t1'])
  })
})

describe('accessory requests filter (ROUT-1110)', () => {
  const usage = () => [
    makeRecord({ id: 'w', traceId: 'work', timestamp: T('01') }),
    makeRecord({ id: 'c1', traceId: 'cls', timestamp: T('02'), callType: 'routing', auxiliary: 'classifier', cost: 0.001 }),
    makeRecord({ id: 'c2', traceId: 'cls', timestamp: T('03'), auxiliary: 'classifier', cost: 0.002 }),
    makeRecord({ id: 't', traceId: 'ttl', timestamp: T('04'), auxiliary: 'title', cost: 0.004 }),
  ]
  const inflight = [{ traceId: 'live', routerId: 'p1', startedAt: Date.now(), entries: [], auxiliary: 'classifier' }]

  it.each([
    ['all', 4, ['cls', 'ttl', 'work'], 1],
    ['only', 3, ['cls', 'ttl'], 0],
    ['exclude', 1, ['work'], 0],
    ['classifier', 2, ['cls'], 0],
    ['summary', 0, [], 0],
  ])('%s: usage and timeline agree, byAuxiliary counts the window, pending requests leave a filtered view', async (auxiliary, calls, ids, pending) => {
    setupData(usage(), [{ id: 'ac', timestamp: T('05'), kind: 'mcp', outcome: 'success', durationMs: 3, name: 'x' }])
    vi.mocked(listOpenTraces).mockReturnValue(inflight as any)
    const u = (await get(`/api/usage?period=all&auxiliary=${auxiliary}`)).json()
    expect(u.summary.totalCalls).toBe(calls)
    expect(u.byAuxiliary).toEqual({ classifier: 2, title: 1 })
    expect(u.inFlight).toHaveLength(pending)
    const t = (await get(`/api/timeline?period=all&auxiliary=${auxiliary}`)).json()
    expect(t.groups.filter((g: any) => g.id !== 'ac').map((g: any) => g.id).sort()).toEqual(ids)
    expect(t.inFlight).toHaveLength(pending)
    expect(t.totals.cost ?? 0).toBeCloseTo(u.summary.totalCost ?? 0, 9)
    if (auxiliary === 'classifier') expect(t.groups[0].auxiliary).toBe('classifier')
    if (auxiliary === 'all') expect(t.inFlight[0].auxiliary).toBe('classifier')
  })

  it.each(['/api/usage', '/api/timeline'])('%s rejects an unknown value with the field', async (url) => {
    setupData(usage())
    const res = await get(`${url}?auxiliary=nope`)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'auxiliary' }] })
  })

  it.each([
    ['viewer', [], 200],
    ['noperm', [{ id: 'noperm', name: 'NoPerm', permissions: [] }], 403],
  ])('role %s filtering answers %s', async (roleId, roles, status) => {
    mockVerifyToken.mockReturnValue({ sub: 'u1' } as any)
    mockReadActivity.mockResolvedValue([])
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'u1', email: 'u@example.com', passwordHash: 'h', roleId, routerIds: [] }]
      if (t === 'roles') return roles
      if (t === 'usage') return usage()
      return []
    })
    for (const url of ['/api/usage?period=all&auxiliary=only', '/api/timeline?period=all&auxiliary=only']) {
      expect((await get(url)).statusCode, url).toBe(status)
    }
  })
})

describe('cache switch (ROUT-1108)', () => {
  const switchStat = (over: Record<string, unknown> = {}) => ({ fromModel: 'a', contextTokens: 4000, rewrittenTokens: 300, cost: 0.0004, reason: 'model_change', ...over })
  const cacheRecords = () => [
    makeRecord({ id: 'cs1', timestamp: T('01'), traceId: 'trA', modelId: 'b', inputTokens: 500, cacheSwitch: switchStat() }),
    makeRecord({ id: 'cs2', timestamp: T('02'), traceId: 'trB', modelId: 'b', inputTokens: 200, tokensUnknown: true, cost: null, cacheSwitch: switchStat({ rewrittenTokens: null, cost: null }) }),
    makeRecord({ id: 'plain', timestamp: T('03'), traceId: 'trC', modelId: 'b', inputTokens: 1000 }),
  ]

  it('summary.cacheSwitch counts switches, rewritten tokens and cost; unknown values stay unknown (AC2, AC3)', async () => {
    setupData(cacheRecords())
    const u = (await get('/api/usage?period=all')).json()
    expect(u.summary.cacheSwitch).toEqual({
      uncachedInputTokens: null, // no call reported cache data: unknown, never counted as not cached (ROUT-1056)
      switches: 2,
      rewrittenTokens: 300,
      unknownTokenSwitches: 1,
      cost: 0.0004,
      unpricedSwitches: 0,
    })
  })

  it('cacheSwitch=true keeps only the switching calls and their summary (AC3)', async () => {
    setupData(cacheRecords())
    const u = (await get('/api/usage?period=all&cacheSwitch=true')).json()
    expect(u.records.map((r: any) => r.id).sort()).toEqual(['cs1', 'cs2'])
    expect(u.summary.totalCalls).toBe(2)
    expect(u.summary.cacheSwitch.switches).toBe(2)
    expect(u.records.find((r: any) => r.id === 'cs1').cacheSwitch).toEqual(switchStat())
  })

  it('cacheSwitch=true narrows the timeline to requests with a switch, and each event carries it (AC3)', async () => {
    setupData(cacheRecords())
    const t = (await get('/api/timeline?period=all&cacheSwitch=true')).json()
    expect(t.groups.map((g: any) => g.id).sort()).toEqual(['trA', 'trB'])
    const ev = t.groups.flatMap((g: any) => g.events).find((e: any) => e.id === 'cs1')
    expect(ev.cacheSwitch.fromModel).toBe('a')
    expect(ev.cacheSwitch.rewrittenTokens).toBe(300)
  })

  it('pinReleased travels in the list, the detail and the timeline (ROUT-1214)', async () => {
    setupData([
      makeRecord({ id: 'pin1', timestamp: T('01'), traceId: 'trP', modelId: 'b', inputTokens: 500, cacheSwitch: switchStat({ pinReleased: 'limit' }) }),
      makeRecord({ id: 'pin2', timestamp: T('02'), traceId: 'trQ', modelId: 'b', inputTokens: 500, cacheSwitch: switchStat({ pinReleased: 'upstream_failed' }) }),
    ])
    const list = (await get('/api/usage?period=all')).json()
    expect(list.records.find((r: any) => r.id === 'pin1').cacheSwitch.pinReleased).toBe('limit')
    expect(list.records.find((r: any) => r.id === 'pin2').cacheSwitch.pinReleased).toBe('upstream_failed')
    expect((await get('/api/usage/pin1')).json().cacheSwitch.pinReleased).toBe('limit')
    const t = (await get('/api/timeline?period=all&cacheSwitch=true')).json()
    expect(t.groups.flatMap((g: any) => g.events).find((e: any) => e.id === 'pin1').cacheSwitch.pinReleased).toBe('limit')
  })

  it('a user without report:read gets 403 on the cache switch filter too (AC5)', async () => {
    mockVerifyToken.mockReturnValue({ sub: 'np' } as any)
    mockReadConfig.mockImplementation(async (t: string) => {
      if (t === 'users') return [{ id: 'np', email: 'np@example.com', passwordHash: 'h', roleId: 'noperm', routerIds: [] }]
      if (t === 'roles') return [{ id: 'noperm', name: 'NoPerm', permissions: [] }]
      return []
    })
    expect((await get('/api/usage?cacheSwitch=true')).statusCode).toBe(403)
    expect((await get('/api/timeline?cacheSwitch=true')).statusCode).toBe(403)
  })
})
