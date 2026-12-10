import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, Permission, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('aborted') } },
}))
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

/** ROUT-1235: update_router_config through the real chain (POST /mcp -> tool -> PUT /api/routers/:id -> audit -> revert). */

const TOOL = 'update_router_config'
const SECRET = 'sk-rt-plaintext-router-secret'
const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[], over: Partial<AccessToken> = {}): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}), ...over,
})
const user = (id: string, roleId: string, tokens: AccessToken[], routerIds: string[] = []) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds, accessTokens: tokens }) as UserConfig
const SCOPE: Permission[] = ['audit:read', 'router:read', 'router:write', 'optimizers:manage']

const OPTIMIZERS = { steps: [{ id: 'session-dedup', enabled: true }] }
const COMPACTOR = { enabled: true, mode: 'if-needed', policies: [{ id: 'truncate-oldest', enabled: true }] }
const CALL_CONFIG = { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { maxOutputTokens: 256 } }, thresholds: { mediumFromTokens: 1000, highFromTokens: 8000 } }
const POLICIES = [{ type: 'cheapest', enabled: true }, { type: 'llm', enabled: false, config: { routingModelId: 'a/1', timeoutMs: 3000 } }]

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  store = {
    users: [
      user('admin', 'admin', [token('admin', SCOPE), token('admin-unscoped'), token('admin-noopt', ['router:read', 'router:write', 'audit:read']),
        token('admin-legacy', undefined, { legacyWriteTools: ['create_router_token'] })]),
      user('operator', 'operator', [token('operator', ['router:read', 'router:write', 'optimizers:manage'])]),
      user('viewer', 'viewer', [token('viewer', SCOPE)]),
      user('assigned', 'admin', [token('assigned', SCOPE)], ['research']),
    ],
    roles: [],
    audit: [],
    settings: {},
    routers: [
      { id: 'support', name: 'support', members: [], kind: 'router', autoRouting: true,
        tokens: [{ id: 'rt1', token: SECRET, tokenSnippet: 'sk-rt-plai', createdAt: '2026-01-01T00:00:00.000Z' }],
        models: [{ modelId: 'a/1', enabled: false, prompt: 'p' }, { modelId: 'b/2' }] },
      { id: 'research', name: 'research', members: [], tokens: [], kind: 'router', autoRouting: true, models: [{ modelId: 'a/1' }] },
      { id: 'bound', name: 'bound', members: [], tokens: [], kind: 'router', autoRouting: true, models: [{ modelId: 'a/1' }],
        routingProfileId: 'balanced', optimizerProfileId: null, optimizersEnabled: true },
    ],
    connections: [{ id: 'c-key', label: 'Key', providerId: 'deepseek', enabled: true, credentials: { apiKey: 'sk-provider-secret' } }],
    instances: ['a/1', 'b/2', 'c/3'].map((id) => ({ id, connectionId: 'c-key', upstreamModelId: id, contextWindow: 0 })),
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
const changeEntries = () => (store['audit'] as any[]).filter((e) => Array.isArray(e.details?.changes))
const settle = () => new Promise((r) => setTimeout(r, 20))
const readConfigOf = async (id: string) => JSON.parse((await call('admin', 'get_router_config', { routerId: id })).text)

describe('update_router_config: each field written, read back, undone', () => {
  // [field, value, what get_router_config shows after the write]
  const CASES: Array<[string, unknown, unknown]> = [
    ['models', [{ modelId: 'b/2' }, { modelId: 'a/1', prompt: 'q' }], [{ modelId: 'b/2' }, { modelId: 'a/1', enabled: false, prompt: 'q' }]],
    ['routingModelId', 'b/2', 'b/2'],
    ['fallbackRoutingModelIds', ['a/1', 'b/2'], ['a/1', 'b/2']],
    ['policies', POLICIES, POLICIES],
    ['keepModelInToolLoop', true, true],
    ['reasoningOutput', 'hide', 'hide'],
    ['reasoningOutput', 'standard', 'standard'],
    ['quotaPriority', true, true],
    ['optimizersEnabled', true, true],
    ['optimizers', OPTIMIZERS, OPTIMIZERS],
    ['compactor', COMPACTOR, COMPACTOR],
    ['callConfig', CALL_CONFIG, CALL_CONFIG],
    // ROUT-1132: the fixed effort per task travels in the same object.
    ['callConfig', { ...CALL_CONFIG, fixedEffortPerTask: true }, { ...CALL_CONFIG, fixedEffortPerTask: true }],
  ]

  it.each(CASES)('%s', async (field, value, shown) => {
    const before = (await readConfigOf('support'))[field]
    const res = await call('admin', TOOL, { routerId: 'support', [field]: value })
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.router[field]).toEqual(shown)
    expect(body.changeId).toEqual(expect.any(String))
    // The router starts with optimizersEnabled off: saved optimizers do not run, and the answer says so.
    expect(body.notices).toEqual(field === 'optimizers' ? [expect.stringContaining('optimizersEnabled is off')] : [])
    expect(Array.isArray(body.warnings)).toBe(true)
    expect(body.router).not.toHaveProperty('allowCacheRewrites')
    expectNoSecrets(res.text, [SECRET])
    // The same value on get_router_config (GET /api/routers/:id) and in the stored router.
    expect((await readConfigOf('support'))[field]).toEqual(shown)
    await settle()
    expect(changeEntries().at(-1)).toMatchObject({ id: body.changeId, action: 'router:update', details: { id: 'support', via: 'mcp', tokenId: 'tok-admin' } })
    const undone = await call('admin', 'revert_config_change', { id: body.changeId })
    expect(undone.isError).toBe(false)
    expect(JSON.parse(undone.text).reverted).toContain(field)
    expect((await readConfigOf('support'))[field]).toEqual(before)
  })

  it('changeId is null when nothing changed', async () => {
    await call('admin', TOOL, { routerId: 'support', quotaPriority: true })
    const again = JSON.parse((await call('admin', TOOL, { routerId: 'support', quotaPriority: true })).text)
    expect(again.changeId).toBeNull()
  })

  it('null removes reasoningOutput', async () => {
    await call('admin', TOOL, { routerId: 'support', reasoningOutput: 'hide' })
    const res = JSON.parse((await call('admin', TOOL, { routerId: 'support', reasoningOutput: null })).text)
    expect(res.router).not.toHaveProperty('reasoningOutput')
    expect(routerOf('support')).not.toHaveProperty('reasoningOutput')
  })

  it('null removes optimizers, compactor and callConfig', async () => {
    await call('admin', TOOL, { routerId: 'support', optimizers: OPTIMIZERS, compactor: COMPACTOR, callConfig: CALL_CONFIG })
    const res = JSON.parse((await call('admin', TOOL, { routerId: 'support', optimizers: null, compactor: null, callConfig: null })).text)
    for (const f of ['optimizers', 'compactor', 'callConfig']) {
      expect(res.router).not.toHaveProperty(f)
      expect(routerOf('support')).not.toHaveProperty(f)
    }
  })
})

describe('update_router_config: refusals write nothing', () => {
  const unchanged = async (fn: () => Promise<{ isError: boolean; text: string }>) => {
    const snapshot = structuredClone(store['routers'])
    const res = await fn()
    await settle()
    expect(res.isError).toBe(true)
    expect(store['routers']).toEqual(snapshot)
    expect(changeEntries()).toHaveLength(0)
    return res.text
  }

  it.each([
    ['models', [{ modelId: 'ghost/x' }]],
    ['models', 'a/1'],
    ['models', [{ modelId: 7 }]],
    ['routingModelId', 'ghost/x'],
    ['routingModelId', 5],
    ['fallbackRoutingModelIds', ['ghost/x']],
    ['fallbackRoutingModelIds', 'a/1'],
    ['policies', [{ type: 'nonexistent', enabled: true }]],
    ['policies', 'cheapest'],
    ['policies', [{ type: 'llm', enabled: true, config: { timeoutMs: 10 } }]],
    ['keepModelInToolLoop', 'yes'],
    ['reasoningOutput', 'Hide'],
    ['reasoningOutput', true],
    ['quotaPriority', 'yes'],
    ['optimizersEnabled', 'yes'],
    ['optimizers', { steps: [{ id: 'nope', enabled: true }] }],
    ['compactor', { enabled: true }],
    ['callConfig', { enabled: 'x' }],
    ['callConfig', { ...CALL_CONFIG, fixedEffortPerTask: 'yes' }],
  ])('an invalid %s (%j) is an error naming the field', async (field, value) => {
    const text = await unchanged(() => call('admin', TOOL, { routerId: 'support', [field]: value }))
    expect(text).toMatch(/^400 /)
    expect(text).toContain(field)
  })

  it('an unknown key or no field is refused before any call', async () => {
    expect(await unchanged(() => call('admin', TOOL, { routerId: 'support', quotaPriority: true, name: 'x' }))).toContain('Unknown field: name')
    expect(await unchanged(() => call('admin', TOOL, { routerId: 'support' }))).toContain('Give at least one of')
  })

  it.each([
    [{ compactor: COMPACTOR }],
    [{ optimizers: OPTIMIZERS }],
    [{ optimizersEnabled: true }],
    [{ quotaPriority: true, compactor: COMPACTOR }],
  ])('%j with a token without optimizers:manage is a 403 and nothing is written', async (args) => {
    const text = await unchanged(() => call('admin-noopt', TOOL, { routerId: 'support', ...args }))
    expect(text).toContain('403')
    expect(text).toContain('optimizers:manage')
  })

  it('a router the owner is not assigned to is not found', async () => {
    expect(await unchanged(() => call('assigned', TOOL, { routerId: 'support', quotaPriority: true }))).toContain('Router not found or not accessible')
  })
})

describe('update_router_config: permissions and roles', () => {
  it('operator with router:write and optimizers:manage writes, compactor included', async () => {
    expect(await listed('operator')).toContain(TOOL)
    const res = await call('operator', TOOL, { routerId: 'support', quotaPriority: true, compactor: COMPACTOR })
    expect(res.isError).toBe(false)
    expect(routerOf('support')).toMatchObject({ quotaPriority: true, compactor: COMPACTOR })
  })

  it('viewer is not offered the tool and is refused, nothing written', async () => {
    expect(await listed('viewer')).not.toContain(TOOL)
    const res = await call('viewer', TOOL, { routerId: 'support', quotaPriority: true })
    expect(res.isError).toBe(true)
    expect(routerOf('support').quotaPriority).toBeUndefined()
  })

  it('a token without an explicit scope is refused with needs_scope, nothing written', async () => {
    expect(await listed('admin-unscoped')).not.toContain(TOOL)
    const res = await call('admin-unscoped', TOOL, { routerId: 'support', quotaPriority: true })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('no explicit permission scope')
    expect(routerOf('support').quotaPriority).toBeUndefined()
  })

  it('reasoningOutput: a viewer and a token without scope are refused, the operator writes it (ROUT-1340)', async () => {
    for (const name of ['viewer', 'admin-unscoped']) {
      expect((await call(name, TOOL, { routerId: 'support', reasoningOutput: 'hide' })).isError).toBe(true)
      expect(routerOf('support').reasoningOutput).toBeUndefined()
    }
    expect((await call('operator', TOOL, { routerId: 'support', reasoningOutput: 'hide' })).isError).toBe(false)
    expect(routerOf('support').reasoningOutput).toBe('hide')
  })

  it('the legacy write tools kept by the upgrade (create_router_token) do not open update_router_config', async () => {
    const names = await listed('admin-legacy')
    expect(names).toContain('create_router_token')
    expect(names).not.toContain(TOOL)
    expect((await call('admin-legacy', TOOL, { routerId: 'support', quotaPriority: true })).isError).toBe(true)
  })

  it('tools/list has no toggle_model, for any token', async () => {
    for (const name of ['admin', 'operator', 'viewer', 'admin-unscoped']) expect(await listed(name)).not.toContain('toggle_model')
    expect((await call('admin', 'toggle_model', { routerId: 'support', modelId: 'a/1' })).isError).toBe(true)
  })
})

describe('update_router_config: concurrency', () => {
  it('two concurrent writes on different fields are both saved', async () => {
    const [a, b] = await Promise.all([
      call('admin', TOOL, { routerId: 'support', quotaPriority: true }),
      call('operator', TOOL, { routerId: 'support', keepModelInToolLoop: true }),
    ])
    expect(a.isError || b.isError).toBe(false)
    expect(routerOf('support')).toMatchObject({ quotaPriority: true, keepModelInToolLoop: true })
  })

  // ROUT-1096: the two router write tools of ROUT-1235 and ROUT-1236 on one router at the same time.
  it('update_router_config and set_router_profiles at the same time on one router are both saved', async () => {
    const [a, b] = await Promise.all([
      call('admin', TOOL, { routerId: 'support', quotaPriority: true }),
      call('operator', 'set_router_profiles', { routerId: 'support', routing: 'cheap' }),
    ])
    expect([a, b].filter((r) => r.isError).map((r) => r.text)).toEqual([])
    expect(routerOf('support')).toMatchObject({ quotaPriority: true, routingProfileId: 'cheap' })
  })

  it('two concurrent writes on the same field leave two audit entries, each one undoable in turn', async () => {
    const [a, b] = await Promise.all([
      call('admin', TOOL, { routerId: 'support', routingModelId: 'b/2' }),
      call('operator', TOOL, { routerId: 'support', routingModelId: 'c/3' }),
    ])
    const ids = [JSON.parse(a.text).changeId, JSON.parse(b.text).changeId]
    expect(ids.every((id) => typeof id === 'string')).toBe(true)
    await settle()
    const entries = changeEntries().filter((e) => ids.includes(e.id))
    expect(entries).toHaveLength(2)
    // The entry that landed last is undone first, back to the value of the other; then that one, back to none.
    const after = (e: any) => e.details.changes.find((c: any) => c.field === 'routingModelId').after
    const last = entries.find((e) => after(e) === routerOf('support').routingModelId)!
    const first = entries.find((e) => e !== last)!
    expect((await call('admin', 'revert_config_change', { id: last.id })).isError).toBe(false)
    expect(routerOf('support').routingModelId).toBe(after(first))
    expect((await call('admin', 'revert_config_change', { id: first.id })).isError).toBe(false)
    expect(routerOf('support')).not.toHaveProperty('routingModelId')
  })
})

describe('update_router_config: notices for fields that are saved but not applied', () => {
  it('policies and callConfig on a router bound to a routing profile', async () => {
    const body = JSON.parse((await call('admin', TOOL, { routerId: 'bound', policies: POLICIES, callConfig: CALL_CONFIG })).text)
    expect(body.notices).toEqual([expect.stringContaining('policies, callConfig: saved, but the router uses routing profile balanced')])
    expect(routerOf('bound').policies).toEqual(POLICIES)
  })

  it('no notice for a field the profile does not take over (quotaPriority on a bound router)', async () => {
    expect(JSON.parse((await call('admin', TOOL, { routerId: 'bound', quotaPriority: true })).text).notices).toEqual([])
  })

  it('optimizers on a router set to no optimizer profile', async () => {
    const body = JSON.parse((await call('admin', TOOL, { routerId: 'bound', optimizers: OPTIMIZERS })).text)
    expect(body.notices).toEqual([expect.stringContaining('no optimizer profile')])
  })

  it('optimizers on a router bound to an optimizer profile', async () => {
    routerOf('bound').optimizerProfileId = 'opt-1'
    const body = JSON.parse((await call('admin', TOOL, { routerId: 'bound', optimizers: OPTIMIZERS })).text)
    expect(body.notices).toEqual([expect.stringContaining('optimizer profile opt-1')])
  })

  it('optimizers while optimizersEnabled is off, and not once it is switched on', async () => {
    const off = JSON.parse((await call('admin', TOOL, { routerId: 'support', optimizers: OPTIMIZERS })).text)
    expect(off.notices).toEqual([expect.stringContaining('optimizersEnabled is off')])
    const on = JSON.parse((await call('admin', TOOL, { routerId: 'support', optimizers: OPTIMIZERS, optimizersEnabled: true })).text)
    expect(on.notices).toEqual([])
  })

  it('a compactor saved switched off', async () => {
    const body = JSON.parse((await call('admin', TOOL, { routerId: 'support', compactor: { ...COMPACTOR, enabled: false } })).text)
    expect(body.notices).toEqual([expect.stringContaining('compactor: saved with enabled false')])
  })
})

describe('update_router_config: switching optimizers off is not a notice', () => {
  it('optimizersEnabled false alone, with saved optimizers, answers no notice', async () => {
    await call('admin', TOOL, { routerId: 'support', optimizers: OPTIMIZERS, optimizersEnabled: true })
    expect(JSON.parse((await call('admin', TOOL, { routerId: 'support', optimizersEnabled: false })).text).notices).toEqual([])
  })
})
