import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, Permission, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('aborted') } },
}))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}), readActivity: vi.fn(async () => []) }))
vi.mock('../usage/usageStore.js', async (orig) => ({ ...(await orig<typeof import('../usage/usageStore.js')>()), readUsageRecords: vi.fn() }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { readUsageRecords } from '../usage/usageStore.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import { CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE } from '../../core/tokens.js'
import { apiRoutes } from '../api/api.js'
import { hashToken } from '../tokens/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'

/** ROUT-1367: the spend limit tools through the real chain (POST /mcp -> tool -> route -> audit). */

const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[]): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}),
})
const user = (id: string, roleId: string, tokens: AccessToken[]) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds: [], accessTokens: tokens }) as UserConfig
const SCOPE: Permission[] = ['spend-groups:read', 'spend-groups:manage']
const SPEND = ['list_spend_groups', 'get_spend_group_dashboard', 'list_spend_limits', 'set_spend_limit', 'delete_spend_limit']
const LIMITS = [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 10 }]

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  store = {
    users: [
      user('admin', 'admin', [token('admin', SCOPE), token('unscoped'), token('narrow', ['router:read'])]),
      user('viewer', 'viewer', [token('viewer', SCOPE)]),
    ],
    roles: [], audit: [], settings: {}, spendLimits: [], spendGroups: [], routers: [], connections: [], instances: [],
  }
  vi.mocked(readConfig).mockImplementation((async (key: string) => store[key] ?? []) as never)
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: unknown) => { store[key] = value }) as never)
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)
  vi.mocked(readUsageRecords).mockResolvedValue([{ userId: 'viewer', timestamp: new Date().toISOString(), cost: 3, inputTokens: 1, outputTokens: 1, outcome: 'success', modelId: 'a/1', routerId: 'r' }] as never)

  const rt = { container: new ServiceContainer(), events: { emit: () => {} } as never }
  await mcpModule.register(rt as never)
  for (const t of [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE] as Token<unknown>[]) rt.container.register(t, {} as never)
  await mcpModule.start?.(rt as never)
  app = Fastify({ logger: false })
  app.decorate('kernel', { container: rt.container } as never)
  await app.register(apiRoutes)
  await app.register(mcpHttpRoutes)
  await app.ready()
})
afterEach(() => app.close())

async function rpc(name: string, method: string, params: object = {}) {
  const res = await app.inject({
    method: 'POST', url: '/mcp',
    headers: { authorization: `Bearer ${raw(name)}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  })
  return res.json().result
}
const call = async (name: string, tool: string, args: object = {}) => {
  const r = await rpc(name, 'tools/call', { name: tool, arguments: args })
  return { isError: r.isError === true, text: r.content[0].text as string }
}
const listed = async (name: string): Promise<string[]> =>
  (await rpc(name, 'tools/list')).tools.map((t: { name: string }) => t.name).filter((n: string) => SPEND.includes(n))
const audited = () => (store['audit'] as Array<{ action: string; result: string }>).map(e => `${e.action} ${e.result}`)
const settle = () => new Promise((r) => setTimeout(r, 20))

describe('spend limit tools over MCP (ROUT-1367)', () => {
  it('lists each tool only to who may call it', async () => {
    expect(await listed('admin')).toEqual(SPEND)
    expect(await listed('viewer')).toEqual(['list_spend_groups', 'get_spend_group_dashboard', 'list_spend_limits'])
    expect(await listed('unscoped')).toEqual(['list_spend_groups', 'get_spend_group_dashboard', 'list_spend_limits'])
    expect(await listed('narrow')).toEqual([])
  })

  it('creates, reads, changes and deletes through the API route, audited by both', async () => {
    const created = JSON.parse((await call('admin', 'set_spend_limit', { userId: 'viewer', limits: LIMITS })).text)
    const duplicate = await call('admin', 'set_spend_limit', { userId: 'viewer', limits: LIMITS })
    expect(duplicate.text).toContain('409 spend_limit_duplicate')
    await call('admin', 'set_spend_limit', { id: created.id, limits: [{ ...LIMITS[0], value: 20 }] })
    const [entry] = JSON.parse((await call('viewer', 'list_spend_limits', { includeInherited: true })).text)
    expect(entry).toMatchObject({ id: created.id, origin: 'limit', orphan: false, usage: [{ current: 3, remaining: 17 }] })
    expect(JSON.parse((await call('admin', 'delete_spend_limit', { id: created.id })).text)).toEqual({ id: created.id, deleted: true })
    expect(store['spendLimits']).toEqual([])
    await settle()
    expect(audited()).toEqual(expect.arrayContaining([
      'spend-limit:create success', 'spend-limit:update success', 'spend-limit:delete success',
      'mcp:set_spend_limit success', 'mcp:delete_spend_limit success',
    ]))
  })

  it.each([['viewer', 'Permission denied: spend-groups:manage is required'], ['unscoped', 'no explicit permission scope'], ['narrow', 'Permission denied']])(
    'refuses a write from %s, with nothing written', async (name, text) => {
      for (const [tool, args] of [['set_spend_limit', { userId: 'viewer', limits: LIMITS }], ['delete_spend_limit', { id: 'x' }]] as const) {
        const res = await call(name, tool, args)
        expect(res.isError).toBe(true)
        expect(res.text).toContain(text)
      }
      await settle()
      expect(store['spendLimits']).toEqual([])
      expect(audited()).toContain('mcp:set_spend_limit forbidden')
    })

  const group = () => { store['spendGroups'] = [{ id: 'g1', name: 'acme', routerIds: ['r'], limits: LIMITS, createdAt: '2026-01-01T00:00:00Z' }] }

  it.each(['admin', 'viewer', 'unscoped'])('gives %s the group trend with the figures of the list', async (name) => {
    group()
    const res = await call(name, 'get_spend_group_dashboard', { groupId: 'g1' })
    expect(res.isError).toBe(false)
    const [fromList] = JSON.parse((await call(name, 'list_spend_groups')).text)
    const body = JSON.parse(res.text)
    expect(body.limits[0]).toMatchObject({ current: 3, remaining: 7 })
    expect(body.limits[0].current).toBe(fromList.usage[0].current)
  })

  it('refuses the trend without spend-groups:read, by token scope and by role', async () => {
    group()
    const narrow = await call('narrow', 'get_spend_group_dashboard', { groupId: 'g1' })
    expect(narrow).toMatchObject({ isError: true, text: 'Permission denied: spend-groups:read is required to call get_spend_group_dashboard.' })
    store['roles'] = [{ id: 'bare', name: 'bare', permissions: ['router:read'] }]
    store['users'].push(user('bare', 'bare', [token('bare', SCOPE)]))
    expect(await listed('bare')).toEqual([])
    const bare = await call('bare', 'get_spend_group_dashboard', { groupId: 'g1' })
    expect(bare.isError).toBe(true)
    expect(bare.text).toContain('Permission denied')
  })

  it.each([[{ groupId: 'nope' }, '404 spend_group_not_found'], [{ groupId: 'g1', limit: 5 }, '400 validation_failed']])('carries the route error for %j', async (args, text) => {
    group()
    const res = await call('admin', 'get_spend_group_dashboard', args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
  })

  it('refuses a read without spend-groups:read', async () => {
    const res = await call('narrow', 'list_spend_limits')
    expect(res).toMatchObject({ isError: true, text: 'Permission denied: spend-groups:read is required to call list_spend_limits.' })
  })
})
