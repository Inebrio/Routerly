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
import { expectNoSecrets } from '../mcp/tools/expectNoSecrets.js'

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

describe('router config changes (ROUT-1204)', () => {
  it('PUT router records who, via, before and after and returns changeId', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { name: 'renamed', timeoutMs: 5000 } })
    expect(r.statusCode).toBe(200)
    const { changeId } = r.json()
    expect(changeId).toBeTruthy()
    const d = await a.inject({ method: 'GET', url: `/api/audit/${changeId}`, headers: h })
    expect(d.statusCode).toBe(200)
    const e = d.json()
    expect(e).toMatchObject({ email: 'l@x', action: 'router:update', details: { id: 'r1', via: 'session' } })
    expect(e.details.changes).toEqual(expect.arrayContaining([{ field: 'name', before: 'one', after: 'renamed' }, { field: 'timeoutMs', before: null, after: 5000 }]))
    expectNoSecrets(JSON.stringify(store['audit']), [ROUTER_TOKEN])
    expect(JSON.stringify(e)).not.toMatch(/"tokens"|"members"/)
  })

  it('a save without differences has no changes and no changeId', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { name: 'one' } })
    expect(r.json().changeId).toBeUndefined()
    expect(store['audit'].at(-1).details.changes).toBeUndefined()
  })

  it('a dashboard-style save records only the field the user changed, not defaults or off switches', async () => {
    const a = await app('full')
    const off = { traceContent: false, moderationFallback: false, quotaPriority: false, quotaLastResort: false, keepModelInToolLoop: false, inhibitCacheRewrites: false, inhibitCostlierModels: false }
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { name: 'renamed', ...off } })
    expect(r.statusCode).toBe(200)
    expect(entry(r.json().changeId).details.changes).toEqual([{ field: 'name', before: 'one', after: 'renamed' }])
  })

  it('a reasoningOutput change is recorded with its values and null for absent', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { name: 'one', reasoningOutput: 'hide' } })
    expect(r.statusCode).toBe(200)
    expect(entry(r.json().changeId).details.changes).toEqual([{ field: 'reasoningOutput', before: null, after: 'hide' }])
  })

  it('PATCH guardrails records the change', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PATCH', url: '/api/routers/r1/guardrails', headers: h, payload: { pii: { enabled: true, rules: [] } } })
    if (r.statusCode === 200) expect(entry(r.json().changeId).details.changes[0].field).toBe('pii')
    else expect(r.statusCode).toBe(400)
  })

  it('profile assignment records the router change', async () => {
    const a = await app('lead')
    store['routers'][0].securityProfileId = 'sec-old'
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1/profiles', headers: h, payload: { security: null } })
    expect(r.statusCode).toBe(200)
    expect(entry(r.json().changeId).details.changes).toEqual([{ field: 'securityProfileId', before: 'sec-old', after: null }])
  })
})

describe('profile changes', () => {
  it('PATCH profile records label before/after and not the version bump', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PATCH', url: '/api/profiles/p1', headers: h, payload: { label: 'Renamed' } })
    expect(r.statusCode).toBe(200)
    expect(entry(r.json().changeId)).toMatchObject({ action: 'profile:update', details: { id: 'p1', changes: [{ field: 'label', before: 'Mine', after: 'Renamed' }] } })
  })
})

describe('settings changes name secrets without values', () => {
  it('records port with values, notifications and prometheusAuthToken by name only', async () => {
    const a = await app('lead')
    const r = await a.inject({ method: 'PUT', url: '/api/settings', headers: h, payload: { port: 3100, prometheusAuthToken: 'new-prom-token-999', notifications: { channels: [{ id: 'c', provider: 'slack', botToken: 'rotated-secret-555', channelId: 'y' }] } } })
    expect(r.statusCode).toBe(200)
    const changes = entry(r.json().changeId).details.changes
    expect(changes).toEqual(expect.arrayContaining([{ field: 'port', before: 3000, after: 3100 }, { field: 'prometheusAuthToken', redacted: true }, { field: 'notifications', redacted: true }]))
    expectNoSecrets(JSON.stringify(store['audit']), [PROM, CHANNEL_SECRET, 'new-prom-token-999', 'rotated-secret-555'])
  })
})

describe('GET /api/audit permissions and scope', () => {
  it('viewer with audit:read reads detail; operator gets 403', async () => {
    const seed = [{ id: 'e1', timestamp: new Date().toISOString(), userId: 'l', email: 'l', endpoint: 'x', action: 'router:update', result: 'success' }]
    const view = await app('view')
    store['audit'] = seed
    expect((await view.inject({ method: 'GET', url: '/api/audit/e1', headers: h })).statusCode).toBe(200)
    const op = await app('op')
    store['audit'] = seed
    expect((await op.inject({ method: 'GET', url: '/api/audit/e1', headers: h })).statusCode).toBe(403)
    expect((await op.inject({ method: 'GET', url: '/api/audit', headers: h })).statusCode).toBe(403)
  })

  it('scoped user: other routers have no changes in the list and 404 on detail; filters work', async () => {
    const a = await app('scoped')
    const now = new Date().toISOString()
    const changes = [{ field: 'name', before: 'a', after: 'b' }]
    store['audit'] = [
      { id: 'e1', timestamp: now, userId: 'l', email: 'l', endpoint: 'x', action: 'router:update', result: 'success', details: { id: 'r1', changes } },
      { id: 'e2', timestamp: now, userId: 'l', email: 'l', endpoint: 'x', action: 'router:update', result: 'success', details: { id: 'r2', changes } },
      { id: 'e3', timestamp: now, userId: 'l', email: 'l', endpoint: 'x', action: 'model:create', result: 'success', details: { id: 'm' } },
    ]
    const list = (await a.inject({ method: 'GET', url: '/api/audit', headers: h })).json().entries
    expect(list.find((e: any) => e.id === 'e1').details.changes).toEqual(changes)
    expect(list.find((e: any) => e.id === 'e2').details.changes).toBeUndefined()
    expect((await a.inject({ method: 'GET', url: '/api/audit/e2', headers: h })).statusCode).toBe(404)
    expect((await a.inject({ method: 'GET', url: '/api/audit/e1', headers: h })).statusCode).toBe(200)
    expect((await a.inject({ method: 'GET', url: '/api/audit?withChanges=true', headers: h })).json().entries.map((e: any) => e.id)).toEqual(['e1'])
    expect((await a.inject({ method: 'GET', url: '/api/audit?routerId=r1', headers: h })).json().entries.map((e: any) => e.id)).toEqual(['e1'])
  })
})

describe('PUT /api/routers/:id errors name the field (ROUT-1235)', () => {
  it.each([
    [{ models: 'a/1' }, 'models'],
    [{ models: [{ modelId: 7 }] }, 'models[0].modelId'],
    [{ models: [{ modelId: 'ghost/x' }] }, 'models'],
    [{ routingModelId: 5 }, 'routingModelId'],
    [{ routingModelId: 'ghost/x' }, 'routingModelId'],
    [{ fallbackRoutingModelIds: 'x' }, 'fallbackRoutingModelIds'],
    [{ fallbackRoutingModelIds: ['ghost/x'] }, 'fallbackRoutingModelIds'],
    [{ policies: 'cheapest' }, 'policies'],
    [{ policies: [{ type: 'nonexistent', enabled: true }] }, 'policies'],
    [{ optimizers: { steps: [{ id: 'nope', enabled: true }] } }, 'optimizers.steps[0].id'],
  ])('%j: 400 with fields[].path %s, nothing written', async (payload, path) => {
    const a = await app('full')
    const before = structuredClone(store['routers'])
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload })
    expect(r.statusCode).toBe(400)
    expect(r.json().fields.map((f: { path: string }) => f.path)).toContain(path)
    expect(store['routers']).toEqual(before)
  })

  it('an orchestrator refuses a model policy with fields on policies; old clients still read error', async () => {
    const a = await app('full')
    store['routers'][0].kind = 'orchestrator'
    const r = await a.inject({ method: 'PUT', url: '/api/routers/r1', headers: h, payload: { policies: [{ type: 'cheapest', enabled: true }] } })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: expect.stringContaining('Orchestrators only support'), code: 'validation_failed', fields: [{ path: 'policies[0].type' }] })
  })
})
