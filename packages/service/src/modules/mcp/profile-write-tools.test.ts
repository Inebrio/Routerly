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

/** ROUT-1236: set_router_profiles and update_profile through the real chain (POST /mcp -> tool -> route -> audit -> revert). */

const raw = (name: string) => `sk-rt-mcp-${name}`
const token = (name: string, permissions?: Permission[]): AccessToken => ({
  id: `tok-${name}`, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z',
  ...(permissions ? { permissions } : {}),
})
const user = (id: string, roleId: string, tokens: AccessToken[], routerIds: string[] = []) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds, accessTokens: tokens }) as UserConfig
const SCOPE: Permission[] = ['audit:read', 'router:read', 'router:write', 'profiles:read', 'profiles:manage', 'trace:capture']

const ROUTING = { id: 'rp1', kind: 'routing', version: 1, label: 'Mine', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false }
const OPTIMIZER = { id: 'op1', kind: 'optimizer', version: 1, label: 'Opt', optimizers: { steps: [{ id: 'session-dedup', enabled: true }] }, builtin: false }
const SECURITY = { id: 'sp1', kind: 'security', version: 1, label: 'Sec', guardrails: { rules: [] }, pii: { policies: [] }, builtin: false }

let store: Record<string, any>
let app: FastifyInstance
beforeEach(async () => {
  store = {
    users: [
      user('admin', 'admin', [token('admin', SCOPE), token('admin-unscoped')]),
      user('operator', 'operator', [token('operator', SCOPE)]),
      user('viewer', 'viewer', [token('viewer', SCOPE)]),
      user('assigned', 'admin', [token('assigned', SCOPE)], ['research']),
    ],
    roles: [],
    audit: [],
    settings: {},
    profiles: [ROUTING, OPTIMIZER, SECURITY].map((p) => structuredClone(p)),
    routers: [
      { id: 'support', name: 'support', members: [], tokens: [], kind: 'router', autoRouting: true, models: [{ modelId: 'a/1' }],
        policies: [{ type: 'cheapest', enabled: true }] },
      { id: 'research', name: 'research', members: [], tokens: [], kind: 'router', autoRouting: true, models: [{ modelId: 'a/1' }] },
    ],
    connections: [{ id: 'c-key', label: 'Key', providerId: 'deepseek', enabled: true, credentials: { apiKey: 'sk-provider-secret' } }],
    instances: ['a/1', 'b/2'].map((id) => ({ id, connectionId: 'c-key', upstreamModelId: id, contextWindow: 0 })),
  }
  vi.mocked(readConfig).mockImplementation((async (key: string) => store[key] ?? []) as never)
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: unknown) => { store[key] = value }) as never)
  // One update at a time per process, as the real loader does (its `serialized` queue and file lock).
  const via = updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never)
  let queue: Promise<unknown> = Promise.resolve()
  vi.mocked(updateConfig).mockImplementation(((key: string, mutate: never) => {
    const run = queue.then(() => via(key, mutate))
    queue = run.catch(() => {})
    return run
  }) as never)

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
const profileOf = (id: string) => store['profiles'].find((p: any) => p.id === id)
const changeEntries = () => (store['audit'] as any[]).filter((e) => Array.isArray(e.details?.changes))
const settle = () => new Promise((r) => setTimeout(r, 20))
const readRouter = async (id: string) => JSON.parse((await call('admin', 'get_router_config', { routerId: id })).text)
const readProfile = async (id: string) => JSON.parse((await call('admin', 'get_profile', { id })).text)
const revert = async (id: string) => {
  const res = await call('admin', 'revert_config_change', { id })
  expect(res.isError, res.text).toBe(false)
}
/** The call fails, and neither routers nor profiles nor the change log move. */
const unchanged = async (fn: () => Promise<{ isError: boolean; text: string }>) => {
  const snapshot = structuredClone({ routers: store['routers'], profiles: store['profiles'] })
  const res = await fn()
  await settle()
  expect(res.isError).toBe(true)
  expect({ routers: store['routers'], profiles: store['profiles'] }).toEqual(snapshot)
  expect(changeEntries()).toHaveLength(0)
  return res.text
}

describe('set_router_profiles: assign, back to custom, none, each undone', () => {
  const FIELD = { routing: 'routingProfileId', optimizer: 'optimizerProfileId', security: 'securityProfileId' } as const

  it.each([['routing', 'rp1'], ['optimizer', 'op1'], ['security', 'sp1']] as const)('%s: assign %s, then custom, then undo both', async (kind, id) => {
    const field = FIELD[kind]
    const assigned = await call('admin', 'set_router_profiles', { routerId: 'support', [kind]: id })
    expect(assigned.isError, assigned.text).toBe(false)
    const body = JSON.parse(assigned.text)
    expect(body.router[field]).toBe(id)
    expect(body.router).not.toHaveProperty('allowCacheRewrites')
    expect(body.changeId).toEqual(expect.any(String))
    expect(body.notices).toEqual(kind === 'routing' ? [expect.stringContaining('routing profile rp1: its policies and call settings apply')] : [])
    expect((await readRouter('support'))[field]).toBe(id)
    // The router's own settings are kept while a profile applies.
    expect(routerOf('support').policies).toEqual([{ type: 'cheapest', enabled: true }])
    await settle()
    expect(changeEntries().at(-1)).toMatchObject({ id: body.changeId, action: 'router:profiles:update', details: { id: 'support', via: 'mcp', tokenId: 'tok-admin' } })

    const custom = JSON.parse((await call('admin', 'set_router_profiles', { routerId: 'support', [kind]: { mode: 'custom' } })).text)
    expect(custom.router).not.toHaveProperty(field)
    expect(custom.notices).toEqual([])
    expect(routerOf('support')).not.toHaveProperty(field)
    await settle()
    await revert(custom.changeId)
    expect(routerOf('support')[field]).toBe(id)
    await settle()
    await revert(body.changeId)
    expect(routerOf('support')).not.toHaveProperty(field)
  })

  it.each(['optimizer', 'security'] as const)('%s: null is no profile; undone back to custom, and a profile assigned over none is undone back to none', async (kind) => {
    const field = FIELD[kind]
    const none = JSON.parse((await call('admin', 'set_router_profiles', { routerId: 'support', [kind]: null })).text)
    expect(none.router[field]).toBeNull()
    expect(routerOf('support')[field]).toBeNull()
    expect(none.changeId).toEqual(expect.any(String))
    await settle()
    expect(changeEntries().at(-1).details.changes).toEqual([{ field, before: 'custom', after: null }])
    const assigned = JSON.parse((await call('admin', 'set_router_profiles', { routerId: 'support', [kind]: kind === 'optimizer' ? 'op1' : 'sp1' })).text)
    await settle()
    await revert(assigned.changeId)
    expect(routerOf('support')[field]).toBeNull()
    await settle()
    await revert(none.changeId)
    expect(routerOf('support')).not.toHaveProperty(field)
  })

  it('a built-in profile can be assigned', async () => {
    const body = JSON.parse((await call('admin', 'set_router_profiles', { routerId: 'support', routing: 'cheap', security: 'security-pii' })).text)
    expect(body.router).toMatchObject({ routingProfileId: 'cheap', securityProfileId: 'security-pii' })
  })

  it('changeId is null when nothing changed', async () => {
    await call('admin', 'set_router_profiles', { routerId: 'support', optimizer: 'op1' })
    expect(JSON.parse((await call('admin', 'set_router_profiles', { routerId: 'support', optimizer: 'op1' })).text).changeId).toBeNull()
  })
})

describe('set_router_profiles: refusals write nothing', () => {
  it('routing null is a 400 naming routing', async () => {
    const text = await unchanged(() => call('admin', 'set_router_profiles', { routerId: 'support', routing: null }))
    expect(text).toMatch(/^400 /)
    expect(text).toContain('routing')
  })

  it('an unknown profile, or one of another kind, is a 404 naming the kind', async () => {
    expect(await unchanged(() => call('admin', 'set_router_profiles', { routerId: 'support', security: 'ghost' }))).toContain('404 profile_not_found: Profile not found (security: no security profile "ghost")')
    expect(await unchanged(() => call('admin', 'set_router_profiles', { routerId: 'support', routing: 'op1' }))).toContain('routing')
  })

  it('an unknown key or no kind is refused before any call', async () => {
    expect(await unchanged(() => call('admin', 'set_router_profiles', { routerId: 'support', routing: 'rp1', profileId: 'x' }))).toContain('Unknown field: profileId')
    expect(await unchanged(() => call('admin', 'set_router_profiles', { routerId: 'support' }))).toContain('Give at least one of')
  })

  it('a router the owner is not assigned to is not found', async () => {
    expect(await unchanged(() => call('assigned', 'set_router_profiles', { routerId: 'support', routing: 'rp1' }))).toContain('Router not found or not accessible')
  })

  it('viewer is not offered the tool and is refused; a token without explicit scope gets needs_scope', async () => {
    expect(await listed('viewer')).not.toContain('set_router_profiles')
    await unchanged(() => call('viewer', 'set_router_profiles', { routerId: 'support', routing: 'rp1' }))
    expect(await listed('admin-unscoped')).not.toContain('set_router_profiles')
    expect(await unchanged(() => call('admin-unscoped', 'set_router_profiles', { routerId: 'support', routing: 'rp1' }))).toContain('no explicit permission scope')
  })

  it('operator (router:write) assigns', async () => {
    expect(await listed('operator')).toContain('set_router_profiles')
    expect((await call('operator', 'set_router_profiles', { routerId: 'support', routing: 'rp1' })).isError).toBe(false)
    expect(routerOf('support').routingProfileId).toBe('rp1')
  })
})

describe('update_profile: one field per kind, read back, undone', () => {
  const CASES: Array<[string, string, unknown]> = [
    ['rp1', 'label', 'Renamed'],
    ['rp1', 'policies', [{ type: 'cheapest', enabled: true }, { type: 'health', enabled: false }]],
    ['rp1', 'fallbackStrategy', 'abort'],
    ['rp1', 'rankingAlgorithm', 'default'],
    ['op1', 'optimizers', { steps: [{ id: 'session-dedup', enabled: false }] }],
    ['sp1', 'pii', { policies: [{ entities: ['EMAIL'], target: 'request' }] }],
  ]

  it.each(CASES)('%s %s', async (id, field, value) => {
    const before = (await readProfile(id))[field]
    const res = await call('admin', 'update_profile', { profileId: id, [field]: value })
    expect(res.isError, res.text).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.profile).toMatchObject({ id, [field]: value, version: 2 })
    expect(body.profile).not.toHaveProperty('changeId')
    expect(body.changeId).toEqual(expect.any(String))
    expect((await readProfile(id))[field]).toEqual(value)
    await settle()
    expect(changeEntries().at(-1)).toMatchObject({ id: body.changeId, action: 'profile:update', details: { id, via: 'mcp', tokenId: 'tok-admin' } })
    await revert(body.changeId)
    expect((await readProfile(id))[field]).toEqual(before)
  })

  it('null removes a first-time value (rankingAlgorithm)', async () => {
    await call('admin', 'update_profile', { profileId: 'rp1', rankingAlgorithm: 'default' })
    const body = JSON.parse((await call('admin', 'update_profile', { profileId: 'rp1', rankingAlgorithm: null })).text)
    expect(body.profile).not.toHaveProperty('rankingAlgorithm')
  })
})

describe('update_profile: refusals write nothing', () => {
  it('a built-in profile is a 409 with the way out', async () => {
    expect(await unchanged(() => call('admin', 'update_profile', { profileId: 'cheap', label: 'x' }))).toContain('409 immutable_builtin_profile')
  })

  it('an unknown profile is a 404', async () => {
    expect(await unchanged(() => call('admin', 'update_profile', { profileId: 'ghost', label: 'x' }))).toContain('404 profile_not_found: Profile not found ("ghost")')
  })

  it('set_profile_policy on an unknown profile is a 404 profile_not_found', async () => {
    expect(await unchanged(() => call('admin', 'set_profile_policy', { profileId: 'ghost', type: 'health', enabled: true }))).toContain('404 profile_not_found: Profile not found ("ghost")')
  })

  it.each([
    ['rp1', 'policies', [{ type: 'nonexistent', enabled: true }]],
    ['rp1', 'policies', [{ type: 'llm', enabled: true, config: { routingModelId: 'ghost/x' } }]],
    ['rp1', 'selector', 'cheapest'],
    ['rp1', 'rankingAlgorithm', 'decision-model'],
    ['rp1', 'callConfig', { enabled: 'x' }],
    ['op1', 'optimizers', { steps: [{ id: 'nope', enabled: true }] }],
    ['op1', 'privacyRequirements', { minTier: 'standard' }],
    ['sp1', 'guardrails', { rules: [{ type: 'topic', enabled: true, target: 'request', config: { modelId: 'ghost/j', allowedTopics: 'a' } }] }],
  ])('%s: an invalid %s (%j) is an error naming the field', async (id, field, value) => {
    const extra = field === 'privacyRequirements' ? { label: 'x' } : {}
    const text = await unchanged(() => call('admin', 'update_profile', { profileId: id, [field]: value, ...extra }))
    expect(text).toMatch(/^400 /)
    expect(text).toContain(field === 'rankingAlgorithm' ? 'rankingDecision' : field)
  })

  it.each([
    ['rp1', { guardrails: { detectInjection: true, rules: [] } }, 'guardrails'],
    ['rp1', { label: 'must not change', guardrails: { detectInjection: true, rules: [] } }, 'guardrails'],
    ['op1', { privacyRequirements: { minTier: 'standard' } }, 'privacyRequirements'],
    ['sp1', { label: 'must not change', selector: 'argmax' }, 'selector'],
  ])('%s with %j: a field of another kind is an error naming it, nothing written', async (id, args, field) => {
    const text = await unchanged(() => call('admin', 'update_profile', { profileId: id, ...args }))
    expect(text).toMatch(/^400 /)
    expect(text).toContain(field)
    expect(text).not.toContain('At least one field')
  })

  it('an unknown key, no field or no profileId is refused before any call', async () => {
    expect(await unchanged(() => call('admin', 'update_profile', { profileId: 'rp1', label: 'x', version: 9 }))).toContain('Unknown field: version')
    expect(await unchanged(() => call('admin', 'update_profile', { profileId: 'rp1' }))).toContain('Give at least one of')
    expect(await unchanged(() => call('admin', 'update_profile', { label: 'x' }))).toContain('profileId must be a profile id')
  })

  it('traceContent from an operator is a 403 and nothing is written; from an admin it is saved', async () => {
    expect(await unchanged(() => call('operator', 'update_profile', { profileId: 'rp1', traceContent: true }))).toContain('403')
    const ok = await call('admin', 'update_profile', { profileId: 'rp1', traceContent: true })
    expect(ok.isError, ok.text).toBe(false)
    expect(profileOf('rp1').traceContent).toBe(true)
  })

  it('operator (profiles:manage) changes other fields', async () => {
    expect(await listed('operator')).toContain('update_profile')
    expect((await call('operator', 'update_profile', { profileId: 'rp1', label: 'Op' })).isError).toBe(false)
    expect(profileOf('rp1').label).toBe('Op')
  })

  it('viewer is not offered the tool and is refused; a token without explicit scope gets needs_scope', async () => {
    expect(await listed('viewer')).not.toContain('update_profile')
    await unchanged(() => call('viewer', 'update_profile', { profileId: 'rp1', label: 'x' }))
    expect(await listed('admin-unscoped')).not.toContain('update_profile')
    expect(await unchanged(() => call('admin-unscoped', 'update_profile', { profileId: 'rp1', label: 'x' }))).toContain('no explicit permission scope')
  })
})

describe('update_profile: concurrency', () => {
  it('two concurrent writes on different fields of one profile are both saved', async () => {
    const [a, b] = await Promise.all([
      call('admin', 'update_profile', { profileId: 'rp1', label: 'A' }),
      call('operator', 'update_profile', { profileId: 'rp1', policies: [{ type: 'cheapest', enabled: true }] }),
    ])
    expect(a.isError || b.isError).toBe(false)
    expect(profileOf('rp1')).toMatchObject({ label: 'A', policies: [{ type: 'cheapest', enabled: true }], version: 3 })
  })
})
