import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { ModelInstance, ProviderConnection, RoleConfig, RouterConfig, Settings, UsageRecord, UserConfig } from '@routerly/shared'
import { appendUsageRecords, initConfigDirs, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { mintToken } from '../tokens/tokens.js'
import { apiRoutes } from './api.js'

/** GET /api/usage?cacheQuota=1 (ROUT-1259): the cache and quota block, its permission and the router scope, on real files. */

const connections = [
  { id: 'c-sub', label: 'Sub', providerId: 'anthropic-oauth', enabled: true, quota: { weights: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } },
  { id: 'c-pay', label: 'Pay', providerId: 'openai', enabled: true },
] as unknown as ProviderConnection[]
const instances = [
  { id: 'sub/claude', connectionId: 'c-sub', upstreamModelId: 'claude' },
  { id: 'pay/gpt', connectionId: 'c-pay', upstreamModelId: 'gpt' },
] as unknown as ModelInstance[]
const routers = [
  { id: 'support', name: 'support', models: [{ modelId: 'sub/claude' }], tokens: [] },
  { id: 'research', name: 'research', models: [{ modelId: 'sub/claude' }], tokens: [] },
] as unknown as RouterConfig[]

const withReport = mintToken({ name: 'report', audience: 'api', permissions: ['report:read'] })
const withoutReport = mintToken({ name: 'routers', audience: 'api', permissions: ['router:read'] })
const user = (id: string, roleId: string, routerIds: string[] = [], over: Partial<UserConfig> = {}) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds, ...over }) as unknown as UserConfig

const now = new Date().toISOString()
let n = 0
const call = (routerId: string, modelId: string, over: Partial<UsageRecord> = {}) => ({
  id: `cq${n++}`, timestamp: now, routerId, modelId, modelResolved: true, inputTokens: 0, outputTokens: 0,
  cost: 0, latencyMs: 1, outcome: 'success', callType: 'completion', ...over,
}) as UsageRecord

let app: FastifyInstance
const get = (auth: string, query: string) =>
  app.inject({ method: 'GET', url: `/api/usage${query}`, headers: { authorization: `Bearer ${auth}` } })
const session = (userId: string) => createSessionToken(userId, 'x')

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  await writeConfig('settings', {} as Settings)
  await writeConfig('roles', [{ id: 'blind', name: 'blind', permissions: ['router:read', 'model:read'] }] as RoleConfig[])
  await writeConfig('users', [
    user('admin', 'admin', [], { accessTokens: [withReport.token, withoutReport.token] }),
    user('operator', 'operator'), user('viewer', 'viewer'), user('blind', 'blind'), user('scoped', 'viewer', ['support']),
  ])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', routers)
  await appendUsageRecords([
    // 100 uncached + 600 read + 300 written + 10 out = 100 + 60 + 375 + 50 = 585 quota tokens.
    call('support', 'sub/claude', { traceId: 't1', taskId: 'A', inputTokens: 1000, cachedInputTokens: 600, cacheCreationInputTokens: 300, outputTokens: 10 }),
    call('support', 'pay/gpt', { traceId: 't2', taskId: 'A', inputTokens: 1000, cachedInputTokens: 0, outputTokens: 5 }),
    call('support', 'pay/gpt', { traceId: 't1', callType: 'routing', inputTokens: 40, outputTokens: 2 }),
    // 15 in + 80 out = 15 + 400 = 415 quota tokens.
    call('research', 'sub/claude', { inputTokens: 15, outputTokens: 80 }),
  ])
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterAll(async () => { await app.close() })

describe('GET /api/usage?cacheQuota=1 (ROUT-1259)', () => {
  it('gives total, per router and per model measures, with the share of the connection', async () => {
    const res = await get(session('admin'), '?cacheQuota=1')
    expect(res.statusCode).toBe(200)
    const { total, byRouter, byModel } = res.json().cacheQuota
    expect(total).toMatchObject({
      hitRate: 0.3, callsWithoutCacheData: 1, requests: 2, requestsWithoutTrace: 1, cacheWriteTokensPerMessage: 300, requestsWithCacheWrites: 1,
      tasks: 1, modelSwitchesPerTask: 1, routingCallsPerRequest: 0.5, routingCallsWithoutTrace: 0,
      quotaCalls: 2, quotaTokens: 1000, quotaTokensLastHour: 1000, quotaShare: null, unweightedCalls: 0,
    })
    expect(byRouter.support).toMatchObject({ quotaTokens: 585, quotaShare: 0.585, routingCallsPerRequest: 0.5 })
    expect(byRouter.research).toMatchObject({ quotaTokens: 415, quotaShare: 0.415 })
    expect(byModel['sub/claude']).toMatchObject({ quotaTokens: 1000, quotaShare: 1, routingCallsPerRequest: 1 })
    expect(byModel['pay/gpt']).toMatchObject({ quotaCalls: 0, quotaTokens: null, hitRate: 0 })
  })

  it('a model filter keeps the routing calls and the task sequence of the window', async () => {
    const { total } = (await get(session('admin'), '?cacheQuota=1&modelIds=sub/claude')).json().cacheQuota
    // Task A went sub/claude -> pay/gpt: the switch is still counted although pay/gpt is filtered out.
    expect(total).toMatchObject({ requests: 1, routingCallsPerRequest: 1, modelSwitchesPerTask: 1, quotaTokens: 1000 })
  })

  it('is added only when asked with cacheQuota=1', async () => {
    expect((await get(session('admin'), '')).json()).not.toHaveProperty('cacheQuota')
    expect((await get(session('admin'), '?cacheQuota=true')).json()).not.toHaveProperty('cacheQuota')
  })

  it.each(['operator', 'viewer'])('%s reads it with report:read', async (userId) => {
    const res = await get(session(userId), '?cacheQuota=1')
    expect(res.statusCode).toBe(200)
    expect(res.json().cacheQuota.byRouter.support.quotaShare).toBe(0.585)
  })

  it('a user scoped to some routers sees only them and no share', async () => {
    const { total, byRouter, byModel } = (await get(session('scoped'), '?cacheQuota=1')).json().cacheQuota
    expect(Object.keys(byRouter)).toEqual(['support'])
    expect(total.quotaTokens).toBe(585)
    expect(byRouter.support.quotaShare).toBeNull()
    expect(byModel['sub/claude'].quotaShare).toBeNull()
  })

  it('403 without report:read, for a role and for an API token', async () => {
    const res = await get(session('blind'), '?cacheQuota=1')
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toBe('Required permission: report:read')
    expect((await get(withoutReport.raw, '?cacheQuota=1')).statusCode).toBe(403)
  })

  it('an API token with report:read reads it', async () => {
    const res = await get(withReport.raw, '?cacheQuota=1')
    expect(res.statusCode).toBe(200)
    expect(res.json().cacheQuota.total.quotaTokens).toBe(1000)
  })

  it('an empty period answers null measures', async () => {
    const { total, byRouter } = (await get(session('admin'), '?cacheQuota=1&period=custom&from=2020-01-01&to=2020-01-02')).json().cacheQuota
    expect(total).toMatchObject({ hitRate: null, quotaTokens: null, quotaTokensPeakHour: null, quotaShare: null, routingCallsPerRequest: null })
    // The last hour does not follow the period.
    expect(total.quotaTokensLastHour).toBe(1000)
    expect(byRouter).toEqual({})
  })
})
