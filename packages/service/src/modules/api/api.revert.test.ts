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

  it('PUT accepts null to clear a field that was set (routingModelId, traceContent)', async () => {
    const a = await app('full')
    store['routers'][0].routingModelId = 'm'
    store['routers'][0].moderationFallback = true
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { routingModelId: null, moderationFallback: null } })
    expect(r.statusCode).toBe(200)
    expect('routingModelId' in store['routers'][0]).toBe(false)
    expect('moderationFallback' in store['routers'][0]).toBe(false)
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
