import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { writeFile } from 'node:fs/promises'
import type { ModelInstance, ProviderConnection, RoleConfig, RouterConfig, Settings, UsageRecord, UserConfig } from '@routerly/shared'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { appendUsageRecords, initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { apiRoutes } from './api.js'

/** GET /api/usage/quota-consumption and the router field `quotaConsumptionAlert`, on real files and real sessions (ROUT-1062). */

const connections = [
  { id: 'c-sub', label: 'Sub', providerId: 'anthropic-oauth', enabled: true },
  { id: 'c-pay', label: 'Pay', providerId: 'openai', enabled: true },
] as unknown as ProviderConnection[]
const instances = [
  { id: 'sub/claude', connectionId: 'c-sub', upstreamModelId: 'claude' },
  { id: 'pay/gpt', connectionId: 'c-pay', upstreamModelId: 'gpt' },
] as unknown as ModelInstance[]
const routers = () => [
  { id: 'support', name: 'support', models: [{ modelId: 'sub/claude' }], tokens: [], quotaConsumptionAlert: { tokensPerHour: 100, enabled: true } },
  { id: 'research', name: 'research', models: [{ modelId: 'sub/claude' }], tokens: [] },
] as unknown as RouterConfig[]
const user = (id: string, roleId: string, routerIds: string[] = []) => ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds }) as unknown as UserConfig

const now = new Date().toISOString()
let n = 0
const call = (routerId: string, modelId: string, over: Partial<UsageRecord> = {}) => ({
  id: `q${n++}`, timestamp: now, routerId, modelId, modelResolved: true, inputTokens: 100, outputTokens: 10,
  cost: 0, latencyMs: 1, outcome: 'success', callType: 'completion', ...over,
}) as UsageRecord

let app: FastifyInstance
const as = (userId: string) => ({ authorization: `Bearer ${createSessionToken(userId, 'x')}` })
const get = (userId: string, query = '') => app.inject({ method: 'GET', url: `/api/usage/quota-consumption${query}`, headers: as(userId) })

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  await writeConfig('settings', {} as Settings)
  await writeConfig('roles', [{ id: 'blind', name: 'blind', permissions: ['router:read', 'model:read'] }] as RoleConfig[])
  await writeConfig('users', [user('admin', 'admin'), user('operator', 'operator'), user('viewer', 'viewer'), user('blind', 'blind'), user('scoped', 'viewer', ['research'])])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', routers())
  await appendUsageRecords([
    call('support', 'sub/claude', { tokenId: 't1', cachedInputTokens: 40, cacheCreationInputTokens: 5 }),
    call('support', 'sub/claude', { tokenId: 't2', callType: 'routing' }),
    call('support', 'pay/gpt'),
    call('research', 'sub/claude'),
    call('research', 'deleted/model'),
  ])
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterAll(async () => { await app.close() })

describe('GET /api/usage/quota-consumption', () => {
  it.each(['admin', 'operator', 'viewer'])('%s reads rows, totals and alerts', async (userId) => {
    const res = await get(userId)
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.totals).toEqual({ calls: 3, inputTokens: 300, cachedInputTokens: 40, cacheCreationInputTokens: 5, outputTokens: 30, unknownTokenCalls: 0 })
    expect(body.rows.map((r: { routerId: string; tokenId: string | null }) => [r.routerId, r.tokenId])).toEqual([['research', null], ['support', 't1'], ['support', 't2']])
    expect(body.unclassifiedCalls).toBe(1)
    expect(body.alerts).toEqual([expect.objectContaining({ routerId: 'support', enabled: true, tokensPerHour: 100, tokens: 220, calls: 2, state: 'high' })])
  })

  it('draws the same calls over time, within the router scope of the caller (ROUT-1064)', async () => {
    const sum = (body: { series: { points: Array<{ calls: number; unclassifiedCalls: number }> } }) =>
      body.series.points.reduce((acc, p) => ({ calls: acc.calls + p.calls, unclassified: acc.unclassified + p.unclassifiedCalls }), { calls: 0, unclassified: 0 })
    const all = (await get('viewer')).json()
    expect(all.series.bucket).toBe('hour')
    expect(sum(all)).toEqual({ calls: 3, unclassified: 1 })
    expect(sum((await get('scoped')).json())).toEqual({ calls: 1, unclassified: 1 })
    expect((await get('scoped', '?routerId=support')).json().series.points).toEqual([])
    expect((await get('viewer', '?tokenIds=t2')).json().series.points.at(-1)).toMatchObject({ calls: 1, inputTokens: 100, outputTokens: 10 })
  })

  it('403 without report:read', async () => {
    const res = await get('blind')
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toContain('report:read')
  })

  it('401 without a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/usage/quota-consumption' })).statusCode).toBe(401)
  })

  it('a user limited to a router sees nothing of the others, also when asking for them', async () => {
    const body = (await get('scoped')).json()
    expect(body.rows.map((r: { routerId: string }) => r.routerId)).toEqual(['research'])
    expect(body.alerts).toEqual([])
    const other = (await get('scoped', '?routerId=support')).json()
    expect(other).toMatchObject({ rows: [], alerts: [], unclassifiedCalls: 0 })
  })

  it('sums the same tokens as /api/usage on the quota model', async () => {
    const usage = (await app.inject({ method: 'GET', url: '/api/usage?period=daily&routerId=support&modelIds=sub/claude', headers: as('viewer') })).json()
    const quota = (await get('viewer', '?routerId=support')).json()
    const { calls, inputTokens, cachedInputTokens, cacheCreationInputTokens, outputTokens, unknownTokenCalls } = usage.byModel['sub/claude']
    expect(quota.totals).toEqual({ calls, inputTokens, cachedInputTokens, cacheCreationInputTokens, outputTokens, unknownTokenCalls })
    expect(cacheCreationInputTokens).toBe(5)
  })

  it('filters by router list and token, and by period', async () => {
    expect((await get('viewer', '?routerIds=support&tokenIds=t2')).json().rows).toHaveLength(1)
    expect((await get('viewer', '?period=custom&from=2020-01-01&to=2020-01-02')).json()).toMatchObject({ rows: [], totals: { calls: 0 } })
    expect((await get('viewer', '?period=all')).json().totals.calls).toBe(3)
  })

  it.each([['?period=yesterday', 'period'], ['?period=custom&from=soon', 'from']])('400 on %s', async (query, path) => {
    const res = await get('viewer', query)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [{ path }] })
  })

  it('a read failure is a 500, never zeros', async () => {
    await writeFile(CONFIG_PATHS.instances, '{ not json', { mode: 0o600 })
    try {
      const res = await get('viewer')
      expect(res.statusCode).toBe(500)
      expect(res.json().error).toBe('usage_read_failed')
    } finally {
      await writeConfig('instances', instances)
    }
  })
})

describe('router field quotaConsumptionAlert', () => {
  beforeEach(async () => { await writeConfig('routers', routers()) })
  const put = (userId: string, id: string, payload: object) => app.inject({ method: 'PUT', url: `/api/routers/${id}`, headers: as(userId), payload })
  const post = (userId: string, payload: object) => app.inject({ method: 'POST', url: '/api/routers', headers: as(userId), payload })
  const stored = async (id: string) => (await readConfig('routers')).find(r => r.id === id || r.name === id)!

  it('a new router has no alert unless asked; enabled is stored explicitly, false when absent', async () => {
    expect((await post('operator', { name: 'plain', models: [] })).statusCode).toBe(201)
    expect(await stored('plain')).not.toHaveProperty('quotaConsumptionAlert')
    const res = await post('admin', { name: 'alerted', models: [], quotaConsumptionAlert: { tokensPerHour: 5000 } })
    expect(res.json().quotaConsumptionAlert).toEqual({ tokensPerHour: 5000, enabled: false })
    expect((await stored('alerted')).quotaConsumptionAlert).toEqual({ tokensPerHour: 5000, enabled: false })
  })

  it('PUT: absent keeps it, an object replaces it, null removes it', async () => {
    expect((await put('operator', 'support', { name: 'support' })).statusCode).toBe(200)
    expect((await stored('support')).quotaConsumptionAlert).toEqual({ tokensPerHour: 100, enabled: true })
    await put('operator', 'support', { quotaConsumptionAlert: { tokensPerHour: 7, enabled: false } })
    expect((await stored('support')).quotaConsumptionAlert).toEqual({ tokensPerHour: 7, enabled: false })
    await put('operator', 'support', { quotaConsumptionAlert: null })
    expect(await stored('support')).not.toHaveProperty('quotaConsumptionAlert')
  })

  it.each([
    [{ tokensPerHour: 0 }, 'quotaConsumptionAlert.tokensPerHour'],
    [{ tokensPerHour: 1.5 }, 'quotaConsumptionAlert.tokensPerHour'],
    [{ enabled: true }, 'quotaConsumptionAlert.tokensPerHour'],
    [{ tokensPerHour: 1, enabled: 'yes' }, 'quotaConsumptionAlert.enabled'],
    [{ tokensPerHour: 1, perDay: 2 }, 'quotaConsumptionAlert'],
  ])('400 on %j, nothing written', async (alert, path) => {
    for (const res of [await put('admin', 'support', { quotaConsumptionAlert: alert }), await post('admin', { name: 'bad', models: [], quotaConsumptionAlert: alert })]) {
      expect(res.statusCode).toBe(400)
      expect(res.json()).toMatchObject({ error: 'validation_failed', fields: [expect.objectContaining({ path })] })
    }
    expect(await readConfig('routers')).toEqual(routers())
  })

  it('only routers of kind router: enabling elsewhere is 400, a kind change drops the alert', async () => {
    const res = await post('admin', { name: 'orc', kind: 'orchestrator', candidates: [{ routerId: 'support' }], models: [], quotaConsumptionAlert: { tokensPerHour: 1, enabled: true } })
    expect(res.statusCode).toBe(400)
    expect(res.json().fields[0].path).toBe('quotaConsumptionAlert.enabled')
    const enable = await put('admin', 'support', { kind: 'orchestrator', candidates: [{ routerId: 'research' }], models: [], quotaConsumptionAlert: { tokensPerHour: 1, enabled: true } })
    expect(enable.statusCode).toBe(400)
    const changed = await put('admin', 'support', { kind: 'orchestrator', candidates: [{ routerId: 'research' }], models: [] })
    expect(changed.statusCode).toBe(200)
    expect(await stored('support')).not.toHaveProperty('quotaConsumptionAlert')
  })

  it.each(['viewer', 'blind'])('%s cannot write it (403 without router:write)', async (userId) => {
    const alert = { quotaConsumptionAlert: { tokensPerHour: 1, enabled: true } }
    expect((await put(userId, 'support', alert)).statusCode).toBe(403)
    expect((await post(userId, { name: 'no', models: [], ...alert })).statusCode).toBe(403)
    expect(await readConfig('routers')).toEqual(routers())
  })

  it('is returned as stored by the router reads', async () => {
    const list = (await app.inject({ method: 'GET', url: '/api/routers', headers: as('viewer') })).json()
    expect(list[0].quotaConsumptionAlert).toEqual({ tokensPerHour: 100, enabled: true })
    expect(list[1]).not.toHaveProperty('quotaConsumptionAlert')
  })
})
