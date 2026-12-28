import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, Permission, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(), ConfigUpdateAbort: class extends Error {} }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}), readActivity: vi.fn(async () => []) }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import { CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE } from '../../core/tokens.js'
import { apiRoutes } from '../api/api.js'
import { hashToken } from '../tokens/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'
import { expectNoSecrets } from './tools/expectNoSecrets.js'

/** ROUT-1206: list_config_changes, revert_config_change and the two router writes now on PUT /api/routers/:id, through the real chain. */

const SECRET = 'sk-rt-plaintext-router-secret'
const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[]): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}),
})
const user = (id: string, roleId: string, tokens: AccessToken[], routerIds: string[] = []) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds, accessTokens: tokens }) as UserConfig
const SCOPE: Permission[] = ['audit:read', 'router:read', 'router:write']

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  store = {
    users: [
      user('admin', 'admin', [token('admin', SCOPE), token('admin-unscoped'), token('admin-readonly', ['audit:read'])]),
      user('operator', 'operator', [token('operator', SCOPE)]),
      user('viewer', 'viewer', [token('viewer', SCOPE)]),
      user('assigned', 'admin', [token('assigned', SCOPE)], ['research']),
    ],
    roles: [],
    audit: [],
    settings: {},
    routers: [
      { id: 'support', name: 'support', members: [], tokens: [{ id: 'rt1', token: SECRET, tokenSnippet: 'sk-rt-plai', createdAt: '2026-01-01T00:00:00.000Z' }], kind: 'router', autoRouting: true,
        models: [{ modelId: 'a/1', enabled: false, prompt: 'p' }, { modelId: 'b/2' }, { modelId: 'c/3' }] },
      { id: 'research', name: 'research', members: [], tokens: [], kind: 'router', autoRouting: true, models: [{ modelId: 'a/1' }] },
      { id: 'pass', name: 'pass', members: [], tokens: [], kind: 'passthrough', autoRouting: true, models: [] },
    ],
    connections: [], instances: [],
  }
  vi.mocked(readConfig).mockImplementation((async (key: string) => store[key] ?? []) as never)
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: unknown) => { store[key] = value }) as never)
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)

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
const listed = async (name: string): Promise<string[]> => (await rpc(name, 'tools/list')).tools.map((t: { name: string }) => t.name)
const routerOf = (id: string) => store['routers'].find((r: any) => r.id === id)
const order = (id: string) => routerOf(id).models.map((m: any) => m.modelId)
const changeEntries = () => (store['audit'] as any[]).filter((e) => Array.isArray(e.details?.changes))
const settle = () => new Promise((r) => setTimeout(r, 20))

describe('reorder_router_models and set_router_quota_last_resort on PUT /api/routers/:id', () => {
  it('reorder keeps the rows and records a router:update entry with changes, via mcp and the token id', async () => {
    const res = await call('admin', 'reorder_router_models', { routerId: 'support', modelIds: ['c/3', 'a/1', 'b/2'] })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ routerId: 'support', models: [{ modelId: 'c/3' }, { modelId: 'a/1', prompt: 'p' }, { modelId: 'b/2' }], revision: expect.any(String) })
    expect(order('support')).toEqual(['c/3', 'a/1', 'b/2'])
    expect(routerOf('support').models[1]).toMatchObject({ modelId: 'a/1', enabled: false, prompt: 'p' })
    await settle()
    const [entry] = changeEntries()
    expect(entry).toMatchObject({ action: 'router:update', userId: 'admin', result: 'success', details: { id: 'support', via: 'mcp', tokenId: 'tok-admin' } })
    expect(JSON.stringify(entry.details.changes)).toContain('models')
    expectNoSecrets(JSON.stringify(entry), [SECRET])
  })

  it('reorder refuses a list that is not a permutation, with nothing written and no change entry', async () => {
    const res = await call('admin', 'reorder_router_models', { routerId: 'support', modelIds: ['a/1', 'a/1', 'b/2'] })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Nothing was changed')
    expect(order('support')).toEqual(['a/1', 'b/2', 'c/3'])
    expect(changeEntries()).toHaveLength(0)
  })

  it('two concurrent reorders end in one of the two orders, no row lost or duplicated, both audited with changes', async () => {
    const A = ['c/3', 'b/2', 'a/1']
    const B = ['b/2', 'c/3', 'a/1']
    await Promise.all([
      call('admin', 'reorder_router_models', { routerId: 'support', modelIds: A }),
      call('operator', 'reorder_router_models', { routerId: 'support', modelIds: B }),
    ])
    await settle()
    expect([A, B]).toContainEqual(order('support'))
    expect(routerOf('support').models).toHaveLength(3)
    expect(routerOf('support').models.find((m: any) => m.modelId === 'a/1')).toMatchObject({ enabled: false, prompt: 'p' })
    expect(changeEntries()).toHaveLength(2)
  })

  it('a model added between the read and the PUT is dropped from the router but kept in the entry before-state, so the change can be undone', async () => {
    // The tool reads the router, then PUTs the permutation; a write landing just before the PUT's lock is simulated here.
    const viaStore = vi.mocked(updateConfig).getMockImplementation()!
    let injected = false
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      if (key === 'routers' && !injected) { injected = true; routerOf('support').models.push({ modelId: 'd/4' }) }
      return viaStore(key as never, mutate as never)
    }) as never)
    const res = await call('admin', 'reorder_router_models', { routerId: 'support', modelIds: ['c/3', 'b/2', 'a/1'] })
    expect(res.isError).toBe(false)
    expect(order('support')).toEqual(['c/3', 'b/2', 'a/1'])
    await settle()
    expect(JSON.stringify(changeEntries()[0]!.details.changes)).toContain('d/4')
  })

  it('set_router_quota_last_resort writes through the route and audits it; a passthrough router is refused', async () => {
    const res = await call('admin', 'set_router_quota_last_resort', { routerId: 'support', enabled: true })
    expect(JSON.parse(res.text)).toEqual({ routerId: 'support', quotaLastResort: true, revision: expect.any(String) })
    expect(routerOf('support').quotaLastResort).toBe(true)
    await settle()
    expect(changeEntries()[0]).toMatchObject({ action: 'router:update', details: { via: 'mcp', tokenId: 'tok-admin' } })
    const refused = await call('admin', 'set_router_quota_last_resort', { routerId: 'pass', enabled: true })
    expect(refused.isError).toBe(true)
    expect(routerOf('pass').quotaLastResort).toBeUndefined()
  })

  it('set_router_forward_unreadable writes through the route and audits it; without router:write it is refused', async () => {
    // The route asks a passthrough router for its pass-through entry on every write.
    routerOf('pass').models = [{ modelId: '__passthrough__' }]
    const res = await call('admin', 'set_router_forward_unreadable', { routerId: 'pass', enabled: true })
    expect(JSON.parse(res.text)).toEqual({ routerId: 'pass', forwardUnreadableRequests: true, revision: expect.any(String) })
    expect(routerOf('pass').forwardUnreadableRequests).toBe(true)
    await settle()
    expect(changeEntries()[0]).toMatchObject({ action: 'router:update', details: { via: 'mcp', tokenId: 'tok-admin', changes: [{ field: 'forwardUnreadableRequests', after: true }] } })
    expect(await listed('viewer')).not.toContain('set_router_forward_unreadable')
    const denied = await call('viewer', 'set_router_forward_unreadable', { routerId: 'support', enabled: true })
    expect(denied.isError).toBe(true)
    expect(routerOf('support').forwardUnreadableRequests).toBeUndefined()
  })

  it('set_router_fixed_effort changes only fixedEffortPerTask through the route, audits it, and off saves false', async () => {
    const cc = { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' } } }
    routerOf('support').callConfig = structuredClone(cc)
    const res = await call('admin', 'set_router_fixed_effort', { routerId: 'support', enabled: true })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ routerId: 'support', fixedEffortPerTask: true, revision: expect.any(String), notices: [] })
    expect(routerOf('support').callConfig).toEqual({ ...cc, fixedEffortPerTask: true })
    await settle()
    expect(changeEntries()[0]).toMatchObject({ action: 'router:update', details: { via: 'mcp', tokenId: 'tok-admin' } })
    const off = await call('admin', 'set_router_fixed_effort', { routerId: 'support', enabled: false })
    expect(JSON.parse(off.text)).toMatchObject({ fixedEffortPerTask: false })
    expect(routerOf('support').callConfig).toEqual({ ...cc, fixedEffortPerTask: false })
  })

  it('set_router_fixed_effort: refused without call settings, without router:write, with a stale revision; a routing profile gives a notice', async () => {
    const none = await call('admin', 'set_router_fixed_effort', { routerId: 'research', enabled: true })
    expect(none.isError).toBe(true)
    expect(none.text).toContain('callConfig is not set on this router')
    expect(routerOf('research').callConfig).toBeUndefined()
    const pass = await call('admin', 'set_router_fixed_effort', { routerId: 'pass', enabled: true })
    expect(pass.text).toContain('only applies to routers of kind router')
    routerOf('research').callConfig = { enabled: true, policies: [], tiers: {} }
    const denied = await call('admin-readonly', 'set_router_fixed_effort', { routerId: 'research', enabled: true })
    expect(denied.isError).toBe(true)
    const stale = await call('admin', 'set_router_fixed_effort', { routerId: 'research', enabled: true, revision: 'stale' })
    expect(stale.isError).toBe(true) // the 409 text is covered with the real abort in management-client.test.ts (WRITERS)
    expect(routerOf('research').callConfig.fixedEffortPerTask).toBeUndefined()
    routerOf('research').routingProfileId = 'prof-1'
    const bound = JSON.parse((await call('admin', 'set_router_fixed_effort', { routerId: 'research', enabled: true })).text)
    expect(bound.notices[0]).toContain('routing profile prof-1')
  })

  it.each(['viewer'])('%s: not listed and refused (403 path), nothing written', async (name) => {
    expect(await listed(name)).not.toContain('reorder_router_models')
    const res = await call(name, 'reorder_router_models', { routerId: 'support', modelIds: ['c/3', 'b/2', 'a/1'] })
    expect(res.isError).toBe(true)
    expect(order('support')).toEqual(['a/1', 'b/2', 'c/3'])
  })
})

describe('list_config_changes and revert_config_change', () => {
  const makeChange = async () => {
    await call('admin', 'set_router_quota_last_resort', { routerId: 'support', enabled: true })
    await settle()
    return changeEntries().at(-1)!.id as string
  }

  it('lists who, what, before and after, via mcp and the token id, with no secret; an entry by id', async () => {
    const id = await makeChange()
    const list = await call('admin', 'list_config_changes', { routerId: 'support' })
    expect(list.isError).toBe(false)
    const body = JSON.parse(list.text)
    expect(body.entries[0]).toMatchObject({ id, userId: 'admin', action: 'router:update', details: { via: 'mcp', tokenId: 'tok-admin' } })
    expect(JSON.stringify(body.entries[0].details.changes)).toContain('quotaLastResort')
    expectNoSecrets(list.text, [SECRET])
    const one = JSON.parse((await call('admin', 'list_config_changes', { id })).text)
    expect(one.id).toBe(id)
    expect(one).toMatchObject({ revert: { requires: expect.arrayContaining(['router:write']) }, revertedBy: [] })
    expect((await call('admin', 'list_config_changes', { id: 'nope' })).isError).toBe(true)
    expect(JSON.parse((await call('admin', 'list_config_changes', { routerId: 'research' })).text).entries).toEqual([])
  })

  it('a user assigned to other routers does not see a change to a router it cannot reach', async () => {
    const id = await makeChange()
    const body = JSON.parse((await call('assigned', 'list_config_changes', {})).text)
    expect(body.entries.find((x: any) => x.id === id)).toBeUndefined()
    expect((await call('assigned', 'list_config_changes', { id })).isError).toBe(true)
  })

  it('revert_config_change puts the value back through the route, records revertOf, and a second revert is a 409', async () => {
    const id = await makeChange()
    expect(routerOf('support').quotaLastResort).toBe(true)
    const res = await call('admin', 'revert_config_change', { id })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ revertOf: id, reverted: expect.arrayContaining(['quotaLastResort']) })
    expect(routerOf('support').quotaLastResort).toBeFalsy()
    await settle()
    expect(store['audit'].some((e: any) => e.details?.revertOf === id && e.details?.via === 'mcp' && e.details?.tokenId === 'tok-admin')).toBe(true)
    // The configuration is no longer what the entry left: undoing it again conflicts.
    const again = await call('admin', 'revert_config_change', { id })
    expect(again.isError).toBe(true)
    expect(again.text).toContain('409')
    expect(again.text).toContain('config_change_conflict')
  })

  it('409 when something changed after the entry, and nothing is written', async () => {
    const id = await makeChange()
    routerOf('support').quotaLastResort = false
    const res = await call('admin', 'revert_config_change', { id })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('409')
    expect(res.text).not.toContain('undefined')
    expect(res.text).toMatch(/quotaLastResort[^;]*: expected .*, current /)
  })

  it('revert of an unknown entry is an error', async () => {
    const res = await call('admin', 'revert_config_change', { id: 'ghost' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('404')
  })

  it('internal key nesting: a revert called through MCP works after an MCP write in the same chain', async () => {
    const id = await makeChange()
    const [a, b] = await Promise.all([call('admin', 'revert_config_change', { id }), call('admin', 'list_config_changes', {})])
    expect(a.isError).toBe(false)
    expect(b.isError).toBe(false)
  })

  describe('permissions and roles', () => {
    it('admin with a scope holding both sees both tools; an unscoped token sees list but not revert', async () => {
      expect(await listed('admin')).toEqual(expect.arrayContaining(['list_config_changes', 'revert_config_change']))
      const unscoped = await listed('admin-unscoped')
      expect(unscoped).toContain('list_config_changes')
      expect(unscoped).not.toContain('revert_config_change')
      const res = await call('admin-unscoped', 'revert_config_change', { id: 'x' })
      expect(res.isError).toBe(true)
      expect(res.text).toContain('Permission denied')
    })

    it('a token scoped only to audit:read lists but cannot revert (not listed, refused)', async () => {
      const id = await makeChange()
      const names = await listed('admin-readonly')
      expect(names).toContain('list_config_changes')
      expect(names).not.toContain('revert_config_change')
      expect((await call('admin-readonly', 'revert_config_change', { id })).isError).toBe(true)
      expect(routerOf('support').quotaLastResort).toBe(true)
    })

    it('operator holds router:write but not audit:read: reverts, does not list', async () => {
      const names = await listed('operator')
      expect(names).toContain('revert_config_change')
      expect(names).not.toContain('list_config_changes')
      expect((await call('operator', 'list_config_changes', {})).isError).toBe(true)
      const id = await makeChange()
      expect((await call('operator', 'revert_config_change', { id })).isError).toBe(false)
    })

    it('viewer holds audit:read but not router:write: lists, no revert (403), nothing written', async () => {
      const id = await makeChange()
      const names = await listed('viewer')
      expect(names).toContain('list_config_changes')
      expect(names).not.toContain('revert_config_change')
      const res = await call('viewer', 'revert_config_change', { id })
      expect(res.isError).toBe(true)
      expect(routerOf('support').quotaLastResort).toBe(true)
    })

    it('a user assigned to one router cannot undo a change to another (route scope)', async () => {
      const id = await makeChange()
      const res = await call('assigned', 'revert_config_change', { id })
      expect(res.isError).toBe(true)
      expect(routerOf('support').quotaLastResort).toBe(true)
    })
  })
})
