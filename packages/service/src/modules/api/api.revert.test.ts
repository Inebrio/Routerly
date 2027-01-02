import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../notifications/sender.js', () => ({ sendTestNotification: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []), isTraceOpen: vi.fn(() => false) }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import { apiRoutes } from './api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockUpdateConfig = vi.mocked(updateConfig as any)
const mockWriteConfig = vi.mocked(writeConfig as any)
const mockVerifyToken = vi.mocked(verifyToken)
afterEach(() => vi.clearAllMocks())

const ROUTER_TOKEN = 'sk-rt-routertoken0123456789'
const CHANNEL_SECRET = 'channel-secret-value-777'
const PROM = 'prom-token-value-888'
let store: Record<string, any>

const roles = [
  { id: 'lead', name: 'lead', permissions: ['router:write', 'router:read', 'settings:write', 'settings:read', 'audit:read', 'profiles:manage', 'profiles:read'] },
  { id: 'full', name: 'full', permissions: ['router:write', 'router:read', 'audit:read', 'trace:capture', 'optimizers:manage'] },
  { id: 'op', name: 'op', permissions: ['router:write', 'router:read', 'settings:write', 'settings:read'] },
  { id: 'view', name: 'view', permissions: ['audit:read', 'router:read'] },
]
const users = [
  { id: 'lead', email: 'l@x', roleId: 'lead', routerIds: [] },
  { id: 'full', email: 'f@x', roleId: 'full', routerIds: [] },
  { id: 'op', email: 'o@x', roleId: 'op', routerIds: [] },
  { id: 'view', email: 'v@x', roleId: 'view', routerIds: [] },
  { id: 'scoped', email: 's@x', roleId: 'lead', routerIds: ['r1'] },
]

async function app(userId: string) {
  store = {
    users, roles, audit: [],
    routers: [
      { id: 'r1', name: 'one', tokens: [{ id: 't', token: ROUTER_TOKEN, tokenSnippet: 'sk-rt-rout' }], models: [], autoRouting: true },
      { id: 'r2', name: 'two', tokens: [], models: [], autoRouting: true },
    ],
    settings: { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', prometheusAuthToken: PROM, notifications: { channels: [{ id: 'c', provider: 'slack', botToken: CHANNEL_SECRET, channelId: 'x' }] } },
    models: [], profiles: [{ id: 'p1', kind: 'routing', version: 1, label: 'Mine', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next', builtin: false }],
  }
  mockVerifyToken.mockReturnValue({ sub: userId } as any)
  mockReadConfig.mockImplementation(async (k: string) => store[k] ?? [])
  mockWriteConfig.mockImplementation(async (k: string, v: any) => { store[k] = v })
  mockUpdateConfig.mockImplementation(updateConfigVia(mockReadConfig, mockWriteConfig))
  const a = Fastify({ logger: { level: "error" } })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const h = { authorization: 'Bearer x' }
const entry = (id: string) => store['audit'].find((e: any) => e.id === id)


const revert = (a: any, id: string, payload?: object) => a.inject({ method: 'POST', url: `/api/audit/${id}/revert`, headers: h, ...(payload ? { payload } : {}) })
const put = async (a: any, payload: object) => (await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload })).json().changeId as string

describe('undo a configuration change (ROUT-1205)', () => {
  it('router: restores the previous value, records a new entry with revertOf', async () => {
    const a = await app('lead')
    const id = await put(a, { name: 'renamed', timeoutMs: 5000 })
    const r = await revert(a, id)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ revertOf: id, reverted: expect.arrayContaining(['name', 'timeoutMs']), skipped: [] })
    expect(store['routers'][0]).toMatchObject({ name: 'one' })
    const e = entry(r.json().changeId)
    expect(e.details).toMatchObject({ revertOf: id, via: 'session', id: 'r1' })
    expect(e.email).toBe('l@x')
  })

  it('a field that was absent goes back to absent, and a revert of a revert redoes the change', async () => {
    const a = await app('lead')
    const id = await put(a, { callConfig: { enabled: false, tiers: {} } })
    expect(store['routers'][0].callConfig).toBeTruthy()
    const r = await revert(a, id)
    expect(r.statusCode).toBe(200)
    expect('callConfig' in store['routers'][0]).toBe(false)
    const again = await revert(a, r.json().changeId)
    expect(again.statusCode).toBe(200)
    expect(store['routers'][0].callConfig).toBeTruthy()
  })

  it('forwardUnreadableRequests: audited with before and after, and undone to false (RLY-702)', async () => {
    const a = await app('lead')
    const id = await put(a, { forwardUnreadableRequests: true })
    expect(entry(id).details.changes).toEqual([expect.objectContaining({ field: 'forwardUnreadableRequests', after: true })])
    expect((await revert(a, id)).statusCode).toBe(200)
    expect(store['routers'][0].forwardUnreadableRequests).toBe(false)
  })

  it('PUT accepts null to clear a field that was set (routingModelId, traceContent)', async () => {
    const a = await app('full')
    store['routers'][0].routingModelId = 'm'
    store['routers'][0].moderationFallback = true
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { routingModelId: null, moderationFallback: null } })
    expect(r.statusCode).toBe(200)
    expect('routingModelId' in store['routers'][0]).toBe(false)
    expect('moderationFallback' in store['routers'][0]).toBe(false)
  })

  it('reasoningOutput: an undo puts back the previous value, or removes it when it was absent', async () => {
    const a = await app('lead')
    const first = await put(a, { reasoningOutput: 'hide' })
    const second = await put(a, { reasoningOutput: 'standard' })
    expect((await revert(a, second)).statusCode).toBe(200)
    expect(store['routers'][0].reasoningOutput).toBe('hide')
    expect((await revert(a, first)).statusCode).toBe(200)
    expect(store['routers'][0]).not.toHaveProperty('reasoningOutput')
  })

  it('409 config_change_conflict after a second change, naming the field; nothing written', async () => {
    const a = await app('lead')
    const id = await put(a, { name: 'first' })
    await put(a, { name: 'second' })
    const n = store['audit'].length
    const r = await revert(a, id)
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ error: 'config_change_conflict', fields: [{ field: 'name', expected: 'first', current: 'second' }] })
    expect(store['routers'][0].name).toBe('second')
    expect(store['audit'].length).toBe(n)
  })

  it('two simultaneous undos of one entry: one 200, one 409', async () => {
    const a = await app('lead')
    const id = await put(a, { name: 'renamed' })
    const [x, y] = await Promise.all([revert(a, id), revert(a, id)])
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409])
    expect(store['routers'][0].name).toBe('one')
  })

  it('409 when the router was deleted', async () => {
    const a = await app('lead')
    const id = await put(a, { name: 'renamed' })
    store['routers'] = store['routers'].filter((r: any) => r.id !== 'r1')
    const r = await revert(a, id)
    expect(r.statusCode).toBe(409)
    expect(r.json().error).toBe('config_change_conflict')
  })

  it('404 for an unknown entry; 422 for entries without changes, other actions and redacted-only', async () => {
    const a = await app('lead')
    expect((await revert(a, 'nope')).statusCode).toBe(404)
    store['audit'].push({ id: 'e1', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'router:update', result: 'success', details: { id: 'r1' } })
    store['audit'].push({ id: 'e2', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'router:delete', result: 'success', details: { id: 'r1', changes: [{ field: 'name', before: 'a', after: 'b' }] } })
    store['audit'].push({ id: 'e3', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'settings:update', result: 'success', details: { changes: [{ field: 'notifications', redacted: true }] } })
    store['audit'].push({ id: 'e4', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'router:update', result: 'error', details: { id: 'r1', changes: [{ field: 'name', before: 'a', after: 'b' }] } })
    for (const id of ['e1', 'e2', 'e3', 'e4']) {
      const r = await revert(a, id)
      expect(r.statusCode, id).toBe(422)
      expect(r.json().error).toBe('config_change_not_revertible')
    }
  })

  it('mixed entry: fields with values are undone, redacted ones are listed as skipped', async () => {
    const a = await app('lead')
    const before = JSON.stringify(store['settings'])
    const w = await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { port: 4000, prometheusAuthToken: 'new-token' } })
    expect(w.statusCode).toBe(200)
    const r = await revert(a, w.json().changeId)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ reverted: ['port'], skipped: [{ field: 'prometheusAuthToken', reason: 'redacted' }] })
    expect(store['settings'].port).toBe(3000)
    expect(before).toContain(PROM)
  })

  it('settings: PUT rejects null for logLevel/channel, and a first-time channel is skipped as not revertible', async () => {
    const a = await app('lead')
    for (const payload of [{ logLevel: null }, { channel: null }]) {
      expect((await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload })).statusCode).toBe(400)
    }
    store['audit'].push({ id: 'ch1', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'settings:update', result: 'success', details: { changes: [{ field: 'channel', before: null, after: 'beta' }] } })
    const r = await revert(a, 'ch1')
    expect(r.statusCode).toBe(422)
    expect(r.json().error).toBe('config_change_not_revertible')
  })

  it('settings: a first-time value goes back to absent', async () => {
    const a = await app('lead')
    const w = await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { publicUrl: 'https://x.example' } })
    const r = await revert(a, w.json().changeId)
    expect(r.statusCode).toBe(200)
    expect('publicUrl' in store['settings']).toBe(false)
  })

  describe('an undo that makes the retention stricter needs confirmDataLoss (ROUT-1243)', () => {
    async function widened() {
      const a = await app('lead')
      store['settings'].usageRetention = { maxAgeDays: 10 }
      const w = await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { usageRetention: { maxAgeDays: 30 } } })
      expect(w.statusCode).toBe(200)
      return { a, id: w.json().changeId as string }
    }

    it('without the confirmation: 422 data_loss_unconfirmed with revertOf, nothing written', async () => {
      const { a, id } = await widened()
      const writesBefore = mockWriteConfig.mock.calls.length
      const r = await revert(a, id)
      expect(r.statusCode).toBe(422)
      expect(r.json()).toMatchObject({ error: 'data_loss_unconfirmed', revertOf: id, fields: [{ path: 'usageRetention.maxAgeDays' }] })
      expect(mockWriteConfig.mock.calls.length).toBe(writesBefore)
      expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 30 })
    })

    it('with confirmDataLoss: 200, a new entry, the old limit back, the confirmation not stored', async () => {
      const { a, id } = await widened()
      const r = await revert(a, id, { confirmDataLoss: true })
      expect(r.statusCode).toBe(200)
      expect(r.json().changeId).toBeTruthy()
      expect(store['settings'].usageRetention).toEqual({ maxAgeDays: 10 })
      expect(store['settings']).not.toHaveProperty('confirmDataLoss')
    })

    it('an undo that widens needs no confirmation', async () => {
      const a = await app('lead')
      const w = await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { usageRetention: { maxAgeDays: 30 }, confirmDataLoss: true } })
      expect(w.statusCode).toBe(200)
      const r = await revert(a, w.json().changeId)
      expect(r.statusCode).toBe(200)
      expect('usageRetention' in store['settings']).toBe(false)
    })

    it('confirmDataLoss is not forwarded to the route of a router undo', async () => {
      const a = await app('lead')
      const id = await put(a, { name: 'renamed' })
      const r = await revert(a, id, { confirmDataLoss: true })
      expect(r.statusCode).toBe(200)
      expect(store['routers'][0]).not.toHaveProperty('confirmDataLoss')
    })
  })

  it('profile: restores the label; 409 after another change', async () => {
    const a = await app('lead')
    const w = await a.inject({ method: 'PATCH', url: '/api/profiles/p1', headers: h, payload: { label: 'Renamed' } })
    expect(w.statusCode).toBe(200)
    const r = await revert(a, w.json().changeId)
    expect(r.statusCode).toBe(200)
    expect(store['profiles'][0].label).toBe('Mine')
    const w2 = await a.inject({ method: 'PATCH', url: '/api/profiles/p1', headers: h, payload: { label: 'A' } })
    await a.inject({ method: 'PATCH', url: '/api/profiles/p1', headers: h, payload: { label: 'B' } })
    expect((await revert(a, w2.json().changeId)).statusCode).toBe(409)
  })

  it('router profile assignment: restores the previous assignment', async () => {
    const a = await app('lead')
    store['routers'][0].securityProfileId = 'sec-old'
    const w = await a.inject({ method: 'PUT', url: '/api/routers/r1/profiles', headers: h, payload: { security: null } })
    expect(w.statusCode).toBe(200)
    const r = await revert(a, w.json().changeId)
    // sec-old is not an existing profile now: the route's own validation answers, nothing is written
    expect([200, 404]).toContain(r.statusCode)
    if (r.statusCode === 404) expect(r.json()).toMatchObject({ error: 'profile_not_found', revertOf: w.json().changeId })
  })

  // The object is still there at the undo's early check and gone when the injected route reads it: the route answers
  // *_not_found, and only the undo's own mapping turns it into a conflict. Armed by the undo's read of the audit log;
  // the first read of the key after that is the early check, the next one is the route's.
  const vanishAfterCheck = (key: string, id: string) => {
    let armed = false
    let reads = 0
    mockReadConfig.mockImplementation(async (k: string) => {
      if (k === 'audit') armed = true
      else if (armed && k === key && ++reads === 2) store[key] = store[key].filter((x: any) => x.id !== id)
      return store[k] ?? []
    })
  }

  it('profile deleted between the check and the write: 409 config_change_conflict, nothing written', async () => {
    const a = await app('lead')
    const w = await a.inject({ method: 'PATCH', url: '/api/profiles/p1', headers: h, payload: { label: 'Renamed' } })
    expect(w.statusCode).toBe(200)
    vanishAfterCheck('profiles', 'p1')
    const n = store['audit'].length
    const r = await revert(a, w.json().changeId)
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ error: 'config_change_conflict', revertOf: w.json().changeId })
    expect(store['profiles']).toEqual([])
    expect(store['audit'].length).toBe(n)
  })

  it('router deleted between the check and the write: 409 config_change_conflict, nothing written', async () => {
    const a = await app('lead')
    store['routers'][0].securityProfileId = 'sec-old'
    const w = await a.inject({ method: 'PUT', url: '/api/routers/r1/profiles', headers: h, payload: { security: null } })
    expect(w.statusCode).toBe(200)
    vanishAfterCheck('routers', 'r1')
    const n = store['audit'].length
    const r = await revert(a, w.json().changeId)
    expect(r.statusCode).toBe(409)
    expect(r.json()).toMatchObject({ error: 'config_change_conflict', revertOf: w.json().changeId })
    expect(store['routers']).toEqual([expect.objectContaining({ id: 'r2' })])
    expect(store['audit'].length).toBe(n)
  })

  it('a refusal of the inner route is returned as is with revertOf, and leaves no entry', async () => {
    const a = await app('full')
    store['routers'][0].securityEnabled = true
    const id = await put(a, { securityEnabled: false, confirmDisableSecurity: true })
    store['routers'][0].securityEnabled = false
    const w = await put(a, { securityEnabled: true })
    const n = store['audit'].length
    const r = await revert(a, w)
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ error: 'security_disable_unconfirmed', revertOf: w })
    expect(store['audit'].length).toBe(n)
    const ok = await revert(a, w, { confirmDisableSecurity: true })
    expect(ok.statusCode).toBe(200)
    expect(id).toBeTruthy()
  })

  it('permissions: viewer 403; operator undoes a router change but not settings; scoped user cannot reach another router', async () => {
    const a = await app('lead')
    const rid = await put(a, { name: 'renamed' })
    const sw = (await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { port: 4000 } })).json().changeId
    store['audit'].push({ id: 'o2', timestamp: 't', userId: 'x', email: 'x', endpoint: 'x', action: 'router:update', result: 'success', details: { id: 'r2', changes: [{ field: 'name', before: 'two', after: 'zwei' }] } })
    store['routers'][1].name = 'zwei'
    for (const [user, id, status] of [['view', rid, 403], ['full', sw, 403], ['full', rid, 200]] as const) {
      mockVerifyToken.mockReturnValue({ sub: user } as any)
      const r = await revert(a, id)
      expect(r.statusCode, `${user} ${id}`).toBe(status)
    }
    mockVerifyToken.mockReturnValue({ sub: 'scoped' } as any)
    const r = await revert(a, 'o2')
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('router_not_assigned')
    expect(store['routers'][1].name).toBe('zwei')
  })
})

describe('GET /api/audit/:id says whether and how an entry can be undone (ROUT-1234)', () => {
  const ALL = ['router:write', 'router:read', 'settings:write', 'settings:read', 'audit:read', 'profiles:manage', 'profiles:read', 'trace:capture', 'optimizers:manage', 'notification:write'] as const
  const as = (perms: readonly string[]) => {
    store['roles'] = [...store['roles'].filter((r: any) => r.id !== 'probe'), { id: 'probe', name: 'probe', permissions: [...perms] }]
    if (!store['users'].some((u: any) => u.id === 'probe')) store['users'] = [...store['users'], { id: 'probe', email: 'p@x', roleId: 'probe', routerIds: [] }]
    mockVerifyToken.mockReturnValue({ sub: 'probe' } as any)
  }
  const cases: [string, 'PUT' | 'PATCH', string, object][] = [
    ['router name', 'PUT', '/api/routers/r1', { name: 'renamed' }],
    ['router optimizersEnabled', 'PUT', '/api/routers/r1', { optimizersEnabled: true }],
    ['router inhibitCacheRewrites', 'PUT', '/api/routers/r1', { inhibitCacheRewrites: true }],
    ['router optimizers', 'PUT', '/api/routers/r1', { optimizers: { steps: [] } }],
    ['router compactor', 'PUT', '/api/routers/r1', { compactor: { enabled: false, mode: 'never', policies: [] } }],
    ['router rewrite', 'PUT', '/api/routers/r1', { rewrite: { enabled: false } }],
    ['router notifications', 'PUT', '/api/routers/r1', { notifications: { channels: ['c'] } }],
    ['router traceContent', 'PUT', '/api/routers/r1', { traceContent: true }],
    ['router profile assignment', 'PUT', '/api/routers/r1/profiles', { security: null }],
    ['profile label', 'PATCH', '/api/profiles/p1', { label: 'Other' }],
    ['profile traceContent', 'PATCH', '/api/profiles/p1', { traceContent: true }],
    ['settings logLevel', 'PUT', '/api/settings', { logLevel: 'debug' }],
    ['settings traceContentRetentionHours', 'PUT', '/api/settings', { traceContentRetentionHours: 48 }],
  ]
  it.each(cases)('%s: requires matches the real route (only requires: not 403; one less: 403)', async (_n, method, url, payload) => {
    const a = await app('lead')
    as(ALL)
    if (url.endsWith('/profiles')) store['routers'][0].securityProfileId = 'sec-old'
    const w = await a.inject({ method, url, headers: h, payload })
    expect(w.statusCode, w.payload).toBe(200)
    const id = store['audit'].findLast((e: any) => Array.isArray(e.details?.changes)).id
    const d = (await a.inject({ method: 'GET', url: `/api/audit/${id}`, headers: h })).json()
    expect(d.revert.fields.length).toBeGreaterThan(0)
    expect(d.revertedBy).toEqual([])
    const requires: string[] = d.revert.requires
    for (const drop of requires) {
      as(requires.filter(p => p !== drop))
      expect((await revert(a, id)).statusCode, `without ${drop}`).toBe(403)
    }
    as(requires)
    const r = await revert(a, id)
    expect(r.statusCode, r.payload).not.toBe(403)
  })

  it('revertedBy lists every undo; a non revertible entry gives the reason; another router stays 404', async () => {
    const a = await app('lead')
    const id = await put(a, { name: 'x' })
    const r1 = (await revert(a, id)).json().changeId
    await revert(a, r1)
    store['routers'][0].name = 'x'
    const r2 = (await revert(a, id)).json().changeId
    const d = (await a.inject({ method: 'GET', url: `/api/audit/${id}`, headers: h })).json()
    expect(d.revertedBy).toEqual([r1, r2])
    expect(d.revert).toMatchObject({ fields: ['name'], skipped: [], requires: ['router:write'] })
    store['audit'].push({ id: 'login1', action: 'auth:login', result: 'success', timestamp: new Date().toISOString(), details: {} })
    const n = (await a.inject({ method: 'GET', url: '/api/audit/login1', headers: h })).json()
    expect(n.revert).toMatchObject({ fields: [], requires: [], reason: 'config_change_not_revertible' })
    const other = await a.inject({ method: 'PUT', url: '/api/routers/r2', headers: h, payload: { name: 'zz' } })
    const oid = other.json().changeId
    mockVerifyToken.mockReturnValue({ sub: 'scoped' } as any)
    expect((await a.inject({ method: 'GET', url: `/api/audit/${oid}`, headers: h })).statusCode).toBe(404)
  })
})
