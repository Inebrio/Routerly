import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { ModelInstance, ProviderConnection, RoleConfig, RouterConfig, Settings, UsageRecord, UserConfig } from '@routerly/shared'
import { appendUsageRecords, initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { apiRoutes } from './api.js'

/** The router field `usageAlerts` on POST/PUT /api/routers and its state in GET /api/usage?cacheQuota=1 (ROUT-1275). */

const connections = [
  { id: 'c-sub', label: 'Sub', providerId: 'anthropic-oauth', enabled: true, quota: { weights: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } },
  { id: 'c-pay', label: 'Pay', providerId: 'openai', enabled: true },
] as unknown as ProviderConnection[]
const instances = [
  { id: 'sub/claude', connectionId: 'c-sub', upstreamModelId: 'claude' },
  { id: 'pay/gpt', connectionId: 'c-pay', upstreamModelId: 'gpt' },
] as unknown as ModelInstance[]
const routers = () => [
  { id: 'support', name: 'support', models: [{ modelId: 'sub/claude' }], tokens: [],
    usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 500 }, cacheWrites: { enabled: false, maxTokensPerMessage: 100 } } },
  { id: 'research', name: 'research', models: [{ modelId: 'sub/claude' }], tokens: [], usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 1000 } } },
  { id: 'writer', name: 'writer', models: [{ modelId: 'pay/gpt' }], tokens: [], usageAlerts: { cacheWrites: { enabled: true, maxTokensPerMessage: 100 } } },
  { id: 'idle', name: 'idle', models: [{ modelId: 'pay/gpt' }], tokens: [], usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 10 }, cacheWrites: { enabled: true, maxTokensPerMessage: 10 } } },
  { id: 'plain', name: 'plain', models: [{ modelId: 'pay/gpt' }], tokens: [] },
] as unknown as RouterConfig[]
const user = (id: string, roleId: string, routerIds: string[] = []) => ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds }) as unknown as UserConfig

const now = Date.now()
let n = 0
const call = (routerId: string, modelId: string, over: Partial<UsageRecord> = {}) => ({
  id: `ua${n++}`, timestamp: new Date(now - 60_000).toISOString(), routerId, modelId, modelResolved: true, inputTokens: 0, outputTokens: 0,
  cost: 0, latencyMs: 1, outcome: 'success', callType: 'completion', ...over,
}) as UsageRecord

let app: FastifyInstance
const as = (userId: string) => ({ authorization: `Bearer ${createSessionToken(userId, 'x')}` })
const put = (userId: string, id: string, payload: object) => app.inject({ method: 'PUT', url: `/api/routers/${id}`, headers: as(userId), payload })
const post = (userId: string, payload: object) => app.inject({ method: 'POST', url: '/api/routers', headers: as(userId), payload })
const stored = async (id: string) => (await readConfig('routers')).find(r => r.id === id || r.name === id)!
const readout = async (userId: string, query = '') =>
  (await app.inject({ method: 'GET', url: `/api/usage?cacheQuota=1${query}`, headers: as(userId) })).json().cacheQuota.usageAlerts

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  await writeConfig('settings', {} as Settings)
  await writeConfig('roles', [{ id: 'blind', name: 'blind', permissions: ['router:read', 'model:read'] }] as RoleConfig[])
  await writeConfig('users', [user('admin', 'admin'), user('operator', 'operator'), user('viewer', 'viewer'), user('blind', 'blind'), user('scoped', 'viewer', ['support'])])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', routers())
  await appendUsageRecords([
    // 100 uncached + 600 read + 300 written + 10 out = 100 + 60 + 375 + 50 = 585 quota tokens, one request with writes.
    call('support', 'sub/claude', { traceId: 's1', inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300, outputTokens: 10 }),
    call('support', 'pay/gpt', { traceId: 's2', inputTokens: 50, outputTokens: 5 }),
    // Two hours ago: outside the alert window whatever the period asked.
    call('support', 'sub/claude', { timestamp: new Date(now - 2 * 3_600_000).toISOString(), inputTokens: 100_000, outputTokens: 10 }),
    // 15 in + 80 out = 15 + 400 = 415 quota tokens.
    call('research', 'sub/claude', { inputTokens: 15, outputTokens: 80 }),
    // Five requests writing 200 cache tokens each.
    ...[1, 2, 3, 4, 5].map(i => call('writer', 'pay/gpt', { traceId: `w${i}`, inputTokens: 300, cacheCreationInputTokens: 200, outputTokens: 1 })),
  ])
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterAll(async () => { await app.close() })

describe('router field usageAlerts', () => {
  beforeEach(async () => { await writeConfig('routers', routers()) })

  it('POST saves it and the reads return it; absent, null and {} mean no alerts', async () => {
    const usageAlerts = { quotaRate: { enabled: true, maxTokensPerHour: 5000 }, cacheWrites: { enabled: false, maxTokensPerMessage: 40 } }
    const res = await post('operator', { name: 'alerted', models: [], usageAlerts })
    expect(res.statusCode).toBe(201)
    expect(res.json().usageAlerts).toEqual(usageAlerts)
    expect((await stored('alerted')).usageAlerts).toEqual(usageAlerts)
    const one = (await app.inject({ method: 'GET', url: `/api/routers/${res.json().id}`, headers: as('viewer') })).json()
    expect(one.usageAlerts).toEqual(usageAlerts)
    for (const [name, body] of [['absent', {}], ['nulled', { usageAlerts: null }], ['empty', { usageAlerts: {} }]] as const) {
      expect((await post('admin', { name, models: [], ...body })).statusCode).toBe(201)
      expect(await stored(name)).not.toHaveProperty('usageAlerts')
    }
  })

  it('PUT: absent keeps it, an object replaces it, null and {} remove it, off keeps the threshold', async () => {
    expect((await put('operator', 'support', { name: 'support' })).statusCode).toBe(200)
    expect((await stored('support')).usageAlerts).toEqual(routers()[0]!.usageAlerts)
    await put('operator', 'support', { usageAlerts: { quotaRate: { enabled: false, maxTokensPerHour: 500 } } })
    expect((await stored('support')).usageAlerts).toEqual({ quotaRate: { enabled: false, maxTokensPerHour: 500 } })
    await put('operator', 'support', { usageAlerts: null })
    expect(await stored('support')).not.toHaveProperty('usageAlerts')
    await put('operator', 'research', { usageAlerts: {} })
    expect(await stored('research')).not.toHaveProperty('usageAlerts')
  })

  it.each([
    [{ quotaRate: { enabled: true, maxTokensPerHour: 0 } }, 'usageAlerts.quotaRate.maxTokensPerHour'],
    [{ quotaRate: { enabled: true, maxTokensPerHour: -1 } }, 'usageAlerts.quotaRate.maxTokensPerHour'],
    [{ quotaRate: { enabled: true, maxTokensPerHour: 1.5 } }, 'usageAlerts.quotaRate.maxTokensPerHour'],
    [{ cacheWrites: { enabled: true, maxTokensPerMessage: 'x' } }, 'usageAlerts.cacheWrites.maxTokensPerMessage'],
    [{ cacheWrites: { maxTokensPerMessage: 10 } }, 'usageAlerts.cacheWrites.enabled'],
    [{ quotaRate: { enabled: true, maxTokensPerHour: 1, perDay: 2 } }, 'usageAlerts.quotaRate'],
    [{ perDay: { enabled: true } }, 'usageAlerts'],
    ['on', 'usageAlerts'],
  ])('400 on %j, nothing written', async (usageAlerts, path) => {
    for (const res of [await put('admin', 'support', { usageAlerts }), await post('admin', { name: 'bad', models: [], usageAlerts })]) {
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [expect.objectContaining({ path })] })
    }
    expect(await readConfig('routers')).toEqual(routers())
  })

  it('only routers of kind router: an enabled alert elsewhere is 400, off ones are not kept, a kind change drops them', async () => {
    const on = { usageAlerts: { cacheWrites: { enabled: true, maxTokensPerMessage: 1 } } }
    for (const kind of [{ kind: 'passthrough' }, { kind: 'orchestrator', candidates: [{ routerId: 'support' }] }]) {
      const res = await post('admin', { name: `k-${kind.kind}`, models: [], ...kind, ...on })
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', message: 'usageAlerts only applies to routers of kind router', fields: [{ path: 'usageAlerts' }] })
    }
    const off = await post('admin', { name: 'pt', kind: 'passthrough', models: [], usageAlerts: { quotaRate: { enabled: false, maxTokensPerHour: 3 } } })
    expect(off.statusCode).toBe(201)
    expect(await stored('pt')).not.toHaveProperty('usageAlerts')
    const enable = await put('admin', 'research', { kind: 'orchestrator', candidates: [{ routerId: 'writer' }], models: [], ...on })
    expect(enable.statusCode).toBe(400)
    expect(await readConfig('routers')).toEqual([...routers(), await stored('pt')])
    const changed = await put('admin', 'research', { kind: 'orchestrator', candidates: [{ routerId: 'writer' }], models: [] })
    expect(changed.statusCode).toBe(200)
    expect(await stored('research')).not.toHaveProperty('usageAlerts')
  })

  it.each(['viewer', 'blind'])('%s cannot write it (403 without router:write)', async (userId) => {
    const body = { usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 1 } } }
    expect((await put(userId, 'support', body)).statusCode).toBe(403)
    expect((await post(userId, { name: 'no', models: [], ...body })).statusCode).toBe(403)
    expect(await readConfig('routers')).toEqual(routers())
  })
})

describe('GET /api/usage?cacheQuota=1: usageAlerts', () => {
  beforeAll(async () => { await writeConfig('routers', routers()) })

  it('states every saved alert over the last 60 minutes, on or off', async () => {
    expect(await readout('viewer')).toEqual({
      support: {
        quotaRate: { enabled: true, threshold: 500, value: 585, exceeded: true },
        cacheWrites: { enabled: false, threshold: 100, value: null, measuredRequests: 1, minRequests: 5, exceeded: null },
      },
      research: { quotaRate: { enabled: true, threshold: 1000, value: 415, exceeded: false } },
      writer: { cacheWrites: { enabled: true, threshold: 100, value: 200, measuredRequests: 5, minRequests: 5, exceeded: true } },
      idle: {
        quotaRate: { enabled: true, threshold: 10, value: 0, exceeded: false },
        cacheWrites: { enabled: true, threshold: 10, value: null, measuredRequests: 0, minRequests: 5, exceeded: null },
      },
    })
  })

  it('ignores the period and the model, type and outcome filters; follows the router filter and the caller scope', async () => {
    const all = await readout('admin')
    const yesterday = new Date(now - 86_400_000).toISOString()
    expect(await readout('admin', `&period=custom&from=${yesterday}&to=${yesterday}`)).toEqual(all)
    expect(await readout('admin', '&modelIds=pay/gpt&outcome=error&callType=routing')).toEqual(all)
    expect(Object.keys(await readout('admin', '&routerId=research'))).toEqual(['research'])
    expect(Object.keys(await readout('admin', '&routerIds=research,writer')).sort()).toEqual(['research', 'writer'])
    expect(await readout('scoped')).toEqual({ support: all.support })
    expect(await readout('scoped', '&routerId=writer')).toEqual({})
  })

  it('403 without report:read', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/usage?cacheQuota=1', headers: as('blind') })).statusCode).toBe(403)
  })
})
