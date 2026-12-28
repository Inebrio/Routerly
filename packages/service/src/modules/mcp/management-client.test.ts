import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { registerQuotaReader, stopProviderPoller } from '../budget/provider-read.js'
import { clearProviderQuota } from '../budget/provider-quota.js'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, Permission, ProviderConnection, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('aborted') } },
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../provider/model-test.js', async (orig) => ({ ...(await orig<typeof import('../provider/model-test.js')>()), testModelConfig: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}), readActivity: vi.fn(async () => []) }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { logAudit } from '../audit/logger.js'
import { readActivity } from '../usage/activity.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import { CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE, RESILIENCE_STORE } from '../../core/tokens.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { setResilienceStore, resilienceModule } from '../resilience/index.js'
import { apiModule } from '../api/index.js'
import { apiRoutes } from '../api/api.js'
import { hashToken } from '../tokens/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'
import { createManagementClient, consumeInternalKey, INTERNAL_KEY_PREFIX, type McpDispatch } from './management-client.js'
import { mcpAuthContext } from '../../test-support/mcp-auth.js'
import { getConnectionQuotaTool, listConnectionsTool } from './tools/config.js'
import { resumeConnectionTool } from './tools/write.js'
import { expectNoSecrets } from './tools/expectNoSecrets.js'
import { routerRevision } from '../api/revision.js'
import { forgetProviderRead, recordProviderRead } from '../budget/provider-quota.js'
import { testModelConfig } from '../provider/model-test.js'

/** The real chain: POST /mcp -> tool -> fastify.inject -> the management API with its own auth hook. */

const mockAudit = vi.mocked(logAudit)

const FULL_ROUTER = {
  id: 'support', name: 'support', members: [],
  models: [{ modelId: 'openai/gpt-4o' }],
  tokens: [{ id: 'rt1', token: 'sk-rt-plaintext-router-secret', tokenSnippet: 'sk-rt-plai', createdAt: '2026-01-01T00:00:00.000Z' }],
  policies: [{ type: 'cheapest', enabled: true }],
  routingModelId: 'openai/gpt-4o-mini',
  keepModelInToolLoop: true,
  optimizersEnabled: true,
  optimizers: { steps: [] },
  compactor: { enabled: true },
  callConfig: { timeoutMs: 5000 },
}
const ROUTERS = [FULL_ROUTER, { id: 'research', name: 'research', members: [], models: [], tokens: [] }]
const ROLES = [
  { id: 'blind', name: 'blind', permissions: ['model:read'] as Permission[] },
  { id: 'routeronly', name: 'routeronly', permissions: ['router:read'] as Permission[] },
]

const raw = (name: string) => `sk-rt-mcp-${name}`
const CONNECTIONS = [
  { id: 'c-sub', label: 'Claude Sub', providerId: 'anthropic-oauth', enabled: true, credentials: { oauthEnc: 'enc-secret-value' }, endpoint: 'https://private.example' },
  { id: 'c-key', label: 'DeepSeek', providerId: 'deepseek', enabled: true, credentials: { apiKey: 'sk-provider-secret' }, quotaCost: { inputPerMillion: 1, outputPerMillion: 2 } },
]
let connections: typeof CONNECTIONS
const INSTANCES = [
  { id: 'ds-chat', connectionId: 'c-key', upstreamModelId: 'deepseek-chat', contextWindow: 0 },
  { id: 'ds-emb', connectionId: 'c-key', upstreamModelId: 'text-embedding-x', contextWindow: 0, capabilities: { embedding: true } },
]
let instances: unknown[]
const token = (name: string, over: Partial<AccessToken> = {}): AccessToken => ({
  id: name, name, audience: 'mcp', tokenHash: hashToken(raw(name)), tokenSnippet: name, createdAt: '2026-01-01T00:00:00.000Z', ...over,
})
const user = (id: string, roleId: string, tokens: AccessToken[], routerIds: string[] = []) =>
  ({ id, email: `${id}@x`, passwordHash: 'x', roleId, routerIds, accessTokens: tokens }) as UserConfig

let users: UserConfig[]
const freshUsers = () => [
  user('admin', 'admin', [
    token('admin'),
    token('admin-conn', { permissions: ['connections:read', 'connections:manage'] }),
    token('admin-conn-write-only', { permissions: ['connections:manage'] }),
    token('admin-read', { permissions: ['router:read'] }),
    token('admin-write', { permissions: ['router:read', 'token:write', 'router:write'] }),
    token('admin-cache', { permissions: ['router:read', 'router:write', 'optimizers:manage'] }),
    token('admin-model', { permissions: ['model:read', 'model:write'] }),
    token('admin-profiles', { permissions: ['profiles:read', 'profiles:manage'] }),
    token('admin-resume', { permissions: ['resilience:manage'] }),
    token('admin-exp', { permissions: ['experiments:read', 'experiments:manage'] }),
    token('admin-exp-read', { permissions: ['experiments:read'] }),
  ]),
  user('operator', 'operator', [token('operator'), token('operator-write', { permissions: ['token:write', 'router:write'] }), token('operator-resume', { permissions: ['resilience:manage'] })]),
  user('viewer', 'viewer', [token('viewer-exp', { permissions: ['experiments:manage'] }), token('viewer'), token('viewer-write', { permissions: ['token:write', 'router:write'] }), token('viewer-resume', { permissions: ['resilience:manage'] })]),
  user('viewer2', 'viewer', [token('viewer-conn', { permissions: ['connections:read', 'connections:manage'] })]),
  user('blind', 'blind', [token('blind')]),
  user('routeronly', 'routeronly', [token('routeronly')]),
  user('assigned', 'viewer', [token('assigned')], ['research']),
]

let app: FastifyInstance
let resilience: InMemoryResilienceStore
beforeEach(async () => {
  vi.clearAllMocks()
  users = freshUsers()
  connections = structuredClone(CONNECTIONS)
  instances = structuredClone(INSTANCES)
  const read = async (key: string) =>
    key === 'users' ? users : key === 'roles' ? ROLES : key === 'routers' ? ROUTERS : key === 'connections' ? connections : key === 'instances' ? instances : key === 'settings' ? {} : []
  vi.mocked(writeConfig).mockImplementation((async (key: string, value: never) => { if (key === 'connections') connections = value; if (key === 'instances') instances = value }) as never)
  vi.mocked(readConfig).mockImplementation(read as never)
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)

  const rt = { container: new ServiceContainer(), events: { emit: () => {} } as never }
  await mcpModule.register(rt as never)
  for (const t of [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE] as Token<unknown>[]) rt.container.register(t, {} as never)
  // the real modules: API_ROUTES registry and POST /api/resilience/reset with its store
  await apiModule.register(rt as never)
  await resilienceModule.register(rt as never)
  resilience = rt.container.resolve(RESILIENCE_STORE) as InMemoryResilienceStore
  await mcpModule.start?.(rt as never)
  app = Fastify({ logger: false })
  app.decorate('kernel', { container: rt.container } as never)
  await app.register(apiRoutes)
  await app.register(mcpHttpRoutes)
  await app.ready()
})
afterEach(async () => { setResilienceStore(undefined); await app.close() })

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
const WRITES = ['create_router_token', 'update_router_config']
const NEW_READS = ['get_router_config', 'list_profiles', 'get_profile']
const actions = (action: string) => mockAudit.mock.calls.map((c) => c[0]).filter((e) => e.action === action)

describe('read tools', () => {
  it('may POST the configuration export and nothing else', async () => {
    const api = createManagementClient(async () => ({ statusCode: 200, payload: '{}' }), mcpAuthContext(), { allowWrite: false })
    await expect(api.request('POST', '/api/config/export', { body: {} })).resolves.toMatchObject({ status: 200 })
    await expect(api.request('POST', '/api/config/import', { body: {} })).rejects.toThrow('A read tool cannot send')
    await expect(api.request('PUT', '/api/config/export', { body: {} })).rejects.toThrow('A read tool cannot send')
  })
})

describe('tools/list by role and token scope', () => {
  it.each(['admin', 'operator', 'viewer', 'admin-read'])('%s without write scope sees no write tool', async (name) => {
    const names = await listed(name)
    expect(names).toContain('get_router_config')
    expect(names.filter((n) => WRITES.includes(n))).toEqual([])
  })
  it.each(['admin', 'operator', 'viewer'])('%s reads profiles', async (name) => {
    expect(await listed(name)).toEqual(expect.arrayContaining(NEW_READS))
  })
  it.each(['admin-write', 'operator-write'])('%s with a write scope sees both write tools', async (name) => {
    expect(await listed(name)).toEqual(expect.arrayContaining(WRITES))
  })
  it('a viewer never gets write tools, whatever the scope says', async () => {
    expect(await listed('viewer-write')).toEqual([])
  })
  it('a role without router:read and profiles:read sees none of the new tools', async () => {
    expect((await listed('blind')).filter((n) => NEW_READS.includes(n))).toEqual([])
  })
})

describe('get_router_config', () => {
  it.each(['admin', 'operator', 'viewer', 'admin-read'])('%s gets the whole configuration and no secret', async (name) => {
    const res = await call(name, 'get_router_config', { routerId: 'support' })
    expect(res.isError).toBe(false)
    const config = JSON.parse(res.text)
    for (const key of ['models', 'policies', 'effectiveRouting', 'optimizers', 'compactor', 'callConfig', 'routingModelId']) expect(config).toHaveProperty(key)
    expect(config).toMatchObject({ keepModelInToolLoop: true, quotaPriority: false, optimizersEnabled: true, inhibitCacheRewrites: false, inhibitCostlierModels: false })
    // ROUT-1149: the deprecated aliases of the API do not reach MCP clients.
    expect(config).not.toHaveProperty('allowCacheRewrites')
    expect(config).not.toHaveProperty('allowCostlierModels')
    expect(res.text).not.toContain('sk-rt-plaintext-router-secret')
  })

  it('records exactly one token use and never logs the internal key', async () => {
    await call('admin', 'get_router_config', { routerId: 'support' })
    expect(actions('access_token:use')).toHaveLength(1)
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(INTERNAL_KEY_PREFIX)
  })

  it('is an isError with an audit entry for a role without router:read', async () => {
    const res = await call('blind', 'get_router_config', { routerId: 'support' })
    expect(res).toMatchObject({ isError: true })
    expect(res.text).toContain('router:read')
    expect(actions('mcp:get_router_config')[0]).toMatchObject({ result: 'forbidden' })
  })

  it('does not find a router the owner is not assigned to', async () => {
    const res = await call('assigned', 'get_router_config', { routerId: 'support' })
    expect(res).toMatchObject({ isError: true })
    expect(res.text).toContain('Router not found or not accessible')
    expect((await call('assigned', 'get_router_config')).isError).toBe(false)
  })

  it('keeps concurrent callers apart', async () => {
    const [a, b] = await Promise.all([call('admin', 'get_router_config', { routerId: 'support' }), call('blind', 'list_profiles'), ])
    expect(a.isError).toBe(false)
    expect(b.isError).toBe(true)
    const results = await Promise.all(['admin', 'assigned', 'viewer', 'assigned'].map((n) => call(n, 'get_router_config', { routerId: 'research' })))
    expect(results.every((r) => !r.isError && JSON.parse(r.text).id === 'research')).toBe(true)
  })
})

describe('list_profiles and get_profile', () => {
  it('lists a short view, filtered by kind, and reads one in full', async () => {
    const list = JSON.parse((await call('viewer', 'list_profiles', { kind: 'routing' })).text)
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((p: any) => p.kind === 'routing' && !('policies' in p))).toBe(true)
    const one = JSON.parse((await call('viewer', 'get_profile', { id: list[0].id })).text)
    expect(one).toHaveProperty('policies')
  })

  it('reports API errors with status and code', async () => {
    expect((await call('viewer', 'get_profile', { id: 'nope' })).text).toBe('404 profile_not_found: Profile not found')
    expect((await call('viewer', 'list_profiles', { kind: 'wrong' })).text).toContain('400 invalid_kind')
    expect((await call('viewer', 'get_profile', { id: '..' })).isError).toBe(true)
    expect((await call('viewer', 'get_profile', { id: 'a/b?c' })).text).toContain('404')
  })

  it.each(['list_profiles', 'get_profile'])('%s is refused without profiles:read', async (tool) => {
    const res = await call('blind', tool, { id: 'x' })
    expect(res.text).toContain('profiles:read')
    expect(actions(`mcp:${tool}`)[0]).toMatchObject({ result: 'forbidden' })
  })
})

describe('write tools', () => {
  it('refuses an unscoped admin token and tells what to do', async () => {
    const res = await call('admin', 'create_router_token', { routerId: 'support' })
    expect(res.text).toContain('no explicit permission scope')
    expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })
  it('runs with a scoped token', async () => {
    expect((await call('operator-write', 'create_router_token', { routerId: 'support' })).isError).toBe(false)
  })
  it('refuses a viewer', async () => {
    expect((await call('viewer-write', 'update_router_config', { routerId: 'support', quotaPriority: true })).isError).toBe(true)
  })
})

describe('manual token values (ROUT-1314)', () => {
  const MANUAL = 'sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oW'
  const EXPERIMENT = { id: 'exp-1', name: 'exp', rotation: 'round_robin', variants: [{ variantId: 'a', routerId: 'support' }], tokens: [] }
  let written: Record<string, unknown> = {}
  beforeEach(() => {
    written = {}
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = async (key: string) => written[key] ?? (key === 'experiments' ? [EXPERIMENT] : (base as (k: string) => Promise<unknown>)(key))
    vi.mocked(readConfig).mockImplementation(read as never)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => { const next = await mutate(await read(key)); written[key] = next; return next }) as never)
  })
  const stored = (key: 'routers' | 'experiments') => (written[key] as Array<{ id: string; tokens: Array<{ token: string }> }>).flatMap((e) => e.tokens.map((t) => t.token))

  it('create_router_token stores the given value through the route, answers without it, audits via mcp', async () => {
    const res = await call('operator-write', 'create_router_token', { routerId: 'research', token: MANUAL })
    expect(res.isError).toBe(false)
    expect(res.text).not.toContain(MANUAL)
    expect(Object.keys(JSON.parse(res.text)).sort()).toEqual(['createdAt', 'id', 'scopes', 'tokenSnippet'])
    expect(stored('routers')).toContain(MANUAL)
    // The route writes its own entry with the MCP token owner; the MCP server adds the mcp:<tool> one.
    expect(actions('token:create')[0]).toMatchObject({ userId: 'operator', details: { routerId: 'research', source: 'manual' } })
    expect(actions('mcp:create_router_token')[0]).toMatchObject({ userId: 'operator', result: 'success' })
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(MANUAL)
  })

  it('carries the rule code (400) and token_taken (409) of the route', async () => {
    expect((await call('operator-write', 'create_router_token', { routerId: 'research', token: 'sk-rt-short' })).text).toMatch(/^400 token_too_short: /)
    const taken = await call('operator-write', 'create_router_token', { routerId: 'research', token: 'sk-rt-plaintext-router-secret' })
    expect(taken.text).toMatch(/^(409 token_taken|400 token_\w+): /)
    vi.mocked(readConfig).mockImplementation((async (key: string) => key === 'experiments' ? [{ ...EXPERIMENT, tokens: [{ id: 'e1', token: MANUAL, tokenSnippet: 'x', createdAt: '' }] }] : key === 'routers' ? ROUTERS : key === 'users' ? users : key === 'roles' ? ROLES : key === 'settings' ? {} : []) as never)
    const dup = await call('operator-write', 'create_router_token', { routerId: 'research', token: MANUAL })
    expect(dup.text).toMatch(/^409 token_taken: /)
    expect(dup.text).not.toContain(MANUAL)
  })

  it('two parallel calls with the same value: one token, the other 409 token_taken (the route lock)', async () => {
    const results = await Promise.all([1, 2].map(() => call('operator-write', 'create_router_token', { routerId: 'research', token: MANUAL })))
    expect(results.map((r) => r.isError).sort()).toEqual([false, true])
    expect(results.find((r) => r.isError)!.text).toMatch(/^409 token_taken: /)
    expect(stored('routers').filter((t) => t === MANUAL)).toHaveLength(1)
  })

  it('create_experiment_token creates a generated or manual token without returning it', async () => {
    const gen = await call('admin-exp', 'create_experiment_token', { experimentId: 'exp-1' })
    expect(gen.isError).toBe(false)
    expect(gen.text).not.toMatch(/sk-rt-[0-9a-f]{64}/)
    const man = await call('admin-exp', 'create_experiment_token', { experimentId: 'exp-1', token: MANUAL })
    expect(man.isError).toBe(false)
    expect(man.text).not.toContain(MANUAL)
    expect(stored('experiments')).toContain(MANUAL)
    expect(actions('experiment:token:create').map((e) => [e.userId, e.details])).toEqual([
      ['admin', { id: 'exp-1', source: 'generated' }], ['admin', { id: 'exp-1', source: 'manual' }]])
    expect(actions('mcp:create_experiment_token')).toHaveLength(2)
    expect((await call('admin-exp', 'create_experiment_token', { experimentId: 'ghost' })).text).toMatch(/^404/)
  })

  it('create_experiment_token is listed only with experiments:manage on a role that has it', async () => {
    expect(await listed('admin-exp')).toContain('create_experiment_token')
    for (const name of ['admin', 'admin-exp-read', 'operator-write', 'viewer-exp']) expect(await listed(name)).not.toContain('create_experiment_token')
    expect((await call('viewer-exp', 'create_experiment_token', { experimentId: 'exp-1' })).isError).toBe(true)
    expect((await call('admin-exp-read', 'create_experiment_token', { experimentId: 'exp-1' })).isError).toBe(true)
    expect(written['experiments']).toBeUndefined()
  })
})

describe('internal key', () => {
  const forged = `${INTERNAL_KEY_PREFIX}${'a'.repeat(64)}`

  it.each(['/api/routers', '/api/routers/support', '/api/profiles'])('401 from outside on %s', async (url) => {
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401)
  })

  it('401 on /mcp', async () => {
    expect((await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${forged}` }, payload: {} })).statusCode).toBe(401)
  })

  it('cannot be replayed, also from inside the call that carried it', async () => {
    let seen = ''
    const statuses: number[] = []
    const dispatch: McpDispatch = async (opts) => {
      seen = String((opts.headers as Record<string, string>)['authorization'])
      const first = await app.inject(opts)
      statuses.push(first.statusCode, (await app.inject(opts)).statusCode)
      return first
    }
    await createManagementClient(dispatch, ctxOf('admin'), { allowWrite: false }).request('GET', '/api/routers')
    statuses.push((await app.inject({ method: 'GET', url: '/api/routers', headers: { authorization: seen } })).statusCode)
    expect(statuses).toEqual([200, 401, 401])
  })

  it('is bound to the method and url it was minted for', async () => {
    const dispatch: McpDispatch = async (opts) => app.inject({ ...opts, url: '/api/profiles' })
    expect((await createManagementClient(dispatch, ctxOf('admin'), { allowWrite: false }).request('GET', '/api/routers')).status).toBe(401)
    expect(consumeInternalKey(forged, 'GET', '/api/routers')).toBeNull()
  })
})

function ctxOf(name: string) {
  const owner = users.find((u) => u.accessTokens!.some((t) => t.id === name))!
  return mcpAuthContext({ user: { id: owner.id, email: owner.email, roleId: owner.roleId }, token: owner.accessTokens!.find((t) => t.id === name)! })
}
const client = (name: string, allowWrite = false) => createManagementClient((o) => app.inject(o), ctxOf(name), { allowWrite })

describe('management client rules', () => {
  it('resolves the identity again on every call: revocation, expiry, suspension and downgrade apply at once', async () => {
    const api = client('admin')
    expect((await api.request('GET', '/api/routers')).status).toBe(200)
    users[0]!.roleId = 'blind'
    expect((await api.request('GET', '/api/routers')).status).toBe(403)
    users[0]!.suspendedAt = '2026-01-01T00:00:00.000Z'
    expect((await api.request('GET', '/api/routers')).status).toBe(401)
    delete users[0]!.suspendedAt
    users[0]!.accessTokens = []
    expect((await api.request('GET', '/api/routers')).status).toBe(401)
  })

  it.each(['/api/me', '/api/me/access-tokens', '/api/auth/login', '/api/setup/status', '/v1/models', '/api/routers/..', '/api/profiles/%2e%2E', '/api/routers?x=1'])(
    'refuses %s', async (path) => {
      await expect(client('admin').request('GET', path)).rejects.toThrow(/cannot call/)
    })

  it('lets only write tools send anything but GET', async () => {
    await expect(client('admin').request('POST', '/api/routers', { body: {} })).rejects.toThrow(/read tool/)
    // The token's scope still decides on the route.
    expect((await client('admin-read', true).request('POST', '/api/routers', { body: { name: 'n' } })).status).toBe(403)
  })
})

describe('GET /api/routers/:id', () => {
  const get = (name: string, id: string) => client(name).request('GET', `/api/routers/${id}`)
  it('answers 200 with router:read, 403 without it', async () => {
    expect((await get('viewer', 'support')).status).toBe(200)
    expect((await get('blind', 'support')).status).toBe(403)
  })
  it('403 router_not_assigned outside the owner assignment, 404 for an unknown id', async () => {
    expect((await get('assigned', 'support')).body).toMatchObject({ error: 'router_not_assigned' })
    expect((await get('admin', 'ghost')).body).toMatchObject({ error: 'router_not_found' })
  })
  it('lists token metadata only to who may see tokens, never the value', async () => {
    const own = JSON.stringify((await get('admin-write', 'support')).body)
    expect(own).toContain('sk-rt-plai')
    expect(own).not.toContain('sk-rt-plaintext-router-secret')
    expect(((await get('blind', 'support')).body as any).tokens).toBeUndefined()
  })
})

describe('GET /api/profiles/:id', () => {
  it('answers 403 without profiles:read', async () => {
    expect((await client('blind').request('GET', '/api/profiles/x')).status).toBe(403)
    expect((await client('viewer').request('GET', '/api/profiles/x')).status).toBe(404)
  })
})

describe('list_connections and set_connection_quota_cost (ROUT-1061)', () => {
  const SECRETS = ['enc-secret-value', 'sk-provider-secret', 'private.example']

  it.each(['admin', 'operator', 'viewer'])('%s lists connections with a whitelist and no secret', async (name) => {
    const res = await call(name, 'list_connections')
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual([
      { id: 'c-sub', label: 'Claude Sub', providerId: 'anthropic-oauth', enabled: true, quotaModel: true, pause: null, liveState: { available: true } },
      { id: 'c-key', label: 'DeepSeek', providerId: 'deepseek', enabled: true, quotaModel: false, quotaCost: { inputPerMillion: 1, outputPerMillion: 2 }, pause: null, liveState: { available: true } },
    ])
    expectNoSecrets(res.text, SECRETS)
  })

  it('is neither listed nor callable without connections:read, and the refusal is audited', async () => {
    expect(await listed('blind')).not.toContain('list_connections')
    expect((await call('blind', 'list_connections')).text).toContain('connections:read')
    expect(actions('mcp:list_connections')[0]).toMatchObject({ result: 'forbidden' })
  })

  it.each(['admin-conn', 'admin-conn-write-only'])('%s sets the price by label through the API route, then clears it by id', async (name) => {
    const set = await call(name, 'set_connection_quota_cost', { connection: ' claude sub ', inputPerMillion: 30, outputPerMillion: 150 })
    expect(set.isError).toBe(false)
    expect(JSON.parse(set.text)).toMatchObject({ id: 'c-sub', quotaCost: { inputPerMillion: 30, outputPerMillion: 150 } })
    expectNoSecrets(set.text, SECRETS)
    expect(connections[0]).toMatchObject({ quotaCost: { inputPerMillion: 30, outputPerMillion: 150 }, credentials: { oauthEnc: 'enc-secret-value' } })
    expect(actions('connection:update')[0]).toMatchObject({ result: 'success' })
    expect(actions('mcp:set_connection_quota_cost')[0]).toMatchObject({ result: 'success' })

    const cleared = await call(name, 'set_connection_quota_cost', { connection: 'c-sub', clear: true })
    expect(JSON.parse(cleared.text)).not.toHaveProperty('quotaCost')
    expect(connections[0]).not.toHaveProperty('quotaCost')
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read', 'viewer-conn'])('%s cannot set it: not listed, call refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain('set_connection_quota_cost')
    const res = await call(name, 'set_connection_quota_cost', { connection: 'c-sub', inputPerMillion: 1, outputPerMillion: 1 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('connections:manage')
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })

  it.each([
    [{ connection: 'c-sub' }, 'or clear: true'],
    [{ connection: 'c-sub', clear: true, inputPerMillion: 1 }, 'or clear: true'],
    [{ connection: 'c-sub', inputPerMillion: 1 }, 'quotaCost.outputPerMillion'],
    [{ connection: 'c-sub', inputPerMillion: -1, outputPerMillion: 1 }, 'quotaCost.inputPerMillion'],
    [{ connection: 'ghost', clear: true }, 'Connection not found'],
    [{ clear: true }, 'connection must be'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-conn', 'set_connection_quota_cost', args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })
})


describe('set_quota_weights (ROUT-1258)', () => {
  const SECRETS = ['enc-secret-value', 'sk-provider-secret', 'private.example']
  const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], freeWindow: 'unified-7d' }
  beforeEach(() => {
    // The support router serves openai/gpt-4o: put it on the subscription connection, which has a quota declared.
    instances.push({ id: 'openai/gpt-4o', connectionId: 'c-sub', upstreamModelId: 'gpt-4o', contextWindow: 0, cost: { inputPerMillion: 2, outputPerMillion: 8 } })
    ;(connections[0] as Record<string, unknown>)['quota'] = structuredClone(stored)
  })

  it.each(['admin-conn', 'admin-conn-write-only'])('%s sets the weights by label keeping the rest of the quota, then clears them', async (name) => {
    const set = await call(name, 'set_quota_weights', { routerId: 'support', connection: ' claude sub ', output: 5, cacheRead: 0 })
    expect(set.isError).toBe(false)
    const body = JSON.parse(set.text)
    expect(body).toMatchObject({ id: 'c-sub', quotaWeights: { output: 5, cacheRead: 0 } })
    expect(body.weights).toEqual([{
      modelId: 'openai/gpt-4o', input: { value: 1, origin: 'price' }, output: { value: 5, origin: 'set' },
      cacheRead: { value: 0, origin: 'set' }, cacheWrite: { value: null, origin: 'unknown' },
    }])
    expectNoSecrets(set.text, SECRETS)
    expect(connections[0]).toMatchObject({ quota: { ...stored, weights: { output: 5, cacheRead: 0 } }, credentials: { oauthEnc: 'enc-secret-value' } })
    expect(actions('connection:update')[0]).toMatchObject({ result: 'success' })
    expect(actions('mcp:set_quota_weights')[0]).toMatchObject({ result: 'success' })

    const cleared = await call(name, 'set_quota_weights', { routerId: 'support', connection: 'c-sub', clear: true })
    expect(cleared.isError).toBe(false)
    expect(JSON.parse(cleared.text)).not.toHaveProperty('quotaWeights')
    expect(JSON.parse(cleared.text).weights[0].output).toEqual({ value: 4, origin: 'price' })
    expect(connections[0]).toMatchObject({ quota: stored })
    expect((connections[0] as Record<string, any>)['quota']).not.toHaveProperty('weights')
  })

  it('a quota left empty by clear is removed', async () => {
    ;(connections[0] as Record<string, unknown>)['quota'] = { weights: { output: 5 } }
    await call('admin-conn', 'set_quota_weights', { routerId: 'support', connection: 'c-sub', clear: true })
    expect(connections[0]).not.toHaveProperty('quota')
  })

  it('refuses a connection the resolved router does not use, and writes nothing', async () => {
    const res = await call('admin-conn', 'set_quota_weights', { routerId: 'support', connection: 'DeepSeek', output: 1 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not used by router support')
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read', 'viewer-conn'])('%s cannot set them: not listed, call refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain('set_quota_weights')
    const res = await call(name, 'set_quota_weights', { routerId: 'support', connection: 'c-sub', output: 1 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('connections:manage')
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })

  it.each([
    [{ routerId: 'support', connection: 'c-sub' }, 'or clear: true'],
    [{ routerId: 'support', connection: 'c-sub', clear: true, output: 1 }, 'or clear: true'],
    [{ routerId: 'support', connection: 'c-sub', input: -1 }, 'quota.weights.input'],
    [{ routerId: 'support', connection: 'ghost', clear: true }, 'Connection not found'],
    [{ routerId: 'support', clear: true }, 'connection must be'],
    [{ connection: 'c-sub', output: 1 }, 'routerId is required'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-conn', 'set_quota_weights', args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })
})

describe('set_connection_quota_alerts (ROUT-1295)', () => {
  const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], freeWindow: 'unified-7d', weights: { output: 5 } }
  beforeEach(() => { (connections[0] as Record<string, unknown>)['quota'] = structuredClone(stored) })

  it.each(['admin-conn', 'admin-conn-write-only'])('%s sets the thresholds by label keeping the rest of the quota, then clears them', async (name) => {
    const set = await call(name, 'set_connection_quota_alerts', { connection: ' claude sub ', alertAt: [50, 80] })
    expect(set.isError).toBe(false)
    expect(JSON.parse(set.text)).toMatchObject({ id: 'c-sub', quotaAlertAt: [50, 80], quotaWeights: { output: 5 } })
    expectNoSecrets(set.text, ['enc-secret-value', 'sk-provider-secret', 'private.example'])
    expect(connections[0]).toMatchObject({ quota: { ...stored, alertAt: [50, 80] }, credentials: { oauthEnc: 'enc-secret-value' } })
    expect(actions('connection:update')[0]).toMatchObject({ result: 'success' })
    expect(actions('mcp:set_connection_quota_alerts')[0]).toMatchObject({ result: 'success' })

    const cleared = await call(name, 'set_connection_quota_alerts', { connection: 'c-sub', clear: true })
    expect(cleared.isError).toBe(false)
    expect(JSON.parse(cleared.text)).not.toHaveProperty('quotaAlertAt')
    expect((connections[0] as Record<string, any>)['quota']).toEqual(stored)
  })

  it('a quota left empty by clear is removed', async () => {
    ;(connections[0] as Record<string, unknown>)['quota'] = { alertAt: [50] }
    await call('admin-conn', 'set_connection_quota_alerts', { connection: 'c-sub', clear: true })
    expect(connections[0]).not.toHaveProperty('quota')
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read', 'viewer-conn'])('%s cannot set them: not listed, call refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain('set_connection_quota_alerts')
    const res = await call(name, 'set_connection_quota_alerts', { connection: 'c-sub', alertAt: [50] })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('connections:manage')
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })

  it.each([
    [{ connection: 'c-sub' }, 'or clear: true'],
    [{ connection: 'c-sub', clear: true, alertAt: [50] }, 'or clear: true'],
    [{ connection: 'c-sub', alertAt: [150] }, 'quota.alertAt[0]'],
    [{ connection: 'ghost', clear: true }, 'Connection not found'],
    [{ clear: true }, 'connection must be'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-conn', 'set_connection_quota_alerts', args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })
})

describe('get_quota_consumption and set_router_quota_consumption_alert (ROUT-1062)', () => {
  const READ = 'get_quota_consumption'
  const SET = 'set_router_quota_consumption_alert'
  let routers: Array<Record<string, unknown> & { id: string }>
  const usage = [
    { id: 'u1', routerId: 'support', timestamp: new Date().toISOString(), modelId: 'sub/claude', modelResolved: true, inputTokens: 900, outputTokens: 100, outcome: 'success', cost: 0, latencyMs: 1 },
    { id: 'u2', routerId: 'research', timestamp: new Date().toISOString(), modelId: 'sub/claude', modelResolved: true, inputTokens: 1, outputTokens: 1, outcome: 'success', cost: 0, latencyMs: 1 },
  ]
  beforeEach(() => {
    routers = structuredClone(ROUTERS) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers
      : key === 'usage' ? usage
      : key === 'instances' ? [{ id: 'sub/claude', connectionId: 'c-sub' }]
      : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const alertOf = (id: string) => routers.find((r) => r.id === id)!['quotaConsumptionAlert']

  it.each(['admin', 'operator', 'viewer'])('%s reads the consumption through the API route', async (name) => {
    const res = await call(name, READ, { routerId: 'support' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ totals: { calls: 1, inputTokens: 900, outputTokens: 100 }, rows: [{ routerId: 'support' }] })
    // The series over time travels with the same body (ROUT-1064).
    expect(JSON.parse(res.text).series.points.at(-1)).toMatchObject({ calls: 1, inputTokens: 900, outputTokens: 100 })
    expect(JSON.parse((await call(name, READ)).text).totals.calls).toBe(2)
  })

  it('get_usage_summary declares an open window ending now, whether from or windowHours opens it (ROUT-1007)', async () => {
    for (const args of [{ groupBy: 'token', compare: 'previous', from: new Date(Date.now() - 6 * 3_600_000).toISOString() }, { groupBy: 'hour', windowHours: 6 }]) {
      const before = Date.now()
      const res = await call('viewer', 'get_usage_summary', args)
      expect(res.isError).toBe(false)
      const end = Date.parse(JSON.parse(res.text).window.to)
      expect(end).toBeGreaterThanOrEqual(before)
      expect(end).toBeLessThanOrEqual(Date.now())
    }
  })

  it('a user limited to a router sees only that router', async () => {
    expect(JSON.parse((await call('assigned', READ)).text).rows).toEqual([expect.objectContaining({ routerId: 'research' })])
    expect((await call('assigned', READ, { routerId: 'support' })).text).toContain('not accessible')
  })

  it('is neither listed nor callable without report:read', async () => {
    for (const name of ['blind', 'admin-read']) {
      expect(await listed(name)).not.toContain(READ)
      expect((await call(name, READ)).text).toContain('report:read')
    }
    expect(actions('mcp:get_quota_consumption')[0]).toMatchObject({ result: 'forbidden' })
  })

  it.each(['admin-write', 'operator-write'])('%s sets, switches and clears the alert through PUT /api/routers/:id', async (name) => {
    const set = await call(name, SET, { routerId: 'support', tokensPerHour: 500 })
    expect(JSON.parse(set.text)).toEqual({ routerId: 'support', quotaConsumptionAlert: { tokensPerHour: 500, enabled: false }, revision: expect.any(String) })
    // The saved threshold is kept when only the switch is given, and the other way round.
    await call(name, SET, { routerId: 'support', enabled: true })
    expect(alertOf('support')).toEqual({ tokensPerHour: 500, enabled: true })
    await call(name, SET, { routerId: 'support', tokensPerHour: 900 })
    expect(alertOf('support')).toEqual({ tokensPerHour: 900, enabled: true })
    expect(routers[0]).toMatchObject({ policies: FULL_ROUTER.policies, tokens: FULL_ROUTER.tokens })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
    const shown = JSON.parse((await call('admin', 'get_router', { routerId: 'support' })).text)
    expect(shown.quotaConsumptionAlert).toEqual({ tokensPerHour: 900, enabled: true })
    const cleared = await call(name, SET, { routerId: 'support', clear: true })
    expect(JSON.parse(cleared.text)).toEqual({ routerId: 'support', quotaConsumptionAlert: null, revision: expect.any(String) })
    expect(alertOf('support')).toBeUndefined()
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read', 'viewer-write'])('%s cannot set it: not listed, call refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'support', enabled: true, tokensPerHour: 1 })
    expect(res.isError).toBe(true)
    expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })

  it.each([
    [{ routerId: 'support' }, 'or clear: true'],
    [{ routerId: 'support', clear: true, enabled: true }, 'or clear: true'],
    [{ routerId: 'support', enabled: true }, 'tokensPerHour is required'],
    [{ routerId: 'support', tokensPerHour: 0 }, 'quotaConsumptionAlert.tokensPerHour'],
    [{ routerId: 'ghost', clear: true }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })
})

describe('set_usage_alerts and the consumption alerts read back (ROUT-1275)', () => {
  const SET = 'set_usage_alerts'
  let routers: Array<Record<string, unknown> & { id: string }>
  const usage = [
    { id: 'u1', routerId: 'support', timestamp: new Date().toISOString(), modelId: 'sub/claude', modelResolved: true, inputTokens: 900, outputTokens: 100, outcome: 'success', callType: 'completion', cost: 0, latencyMs: 1 },
  ]
  beforeEach(() => {
    routers = structuredClone(ROUTERS) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers
      : key === 'usage' ? usage
      : key === 'instances' ? [{ id: 'sub/claude', connectionId: 'c-sub' }]
      : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const alertsOf = (id: string) => routers.find((r) => r.id === id)!['usageAlerts']
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it.each(['admin-write', 'operator-write'])('%s sets, merges and removes the alerts through PUT /api/routers/:id', async (name) => {
    const set = await call(name, SET, { routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 500 } })
    expect(set.isError).toBe(false)
    expect(JSON.parse(set.text)).toEqual({ routerId: 'support', usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 500 } }, revision: expect.any(String) })
    // A field not given keeps the saved one; an alert not given is kept as it is.
    await call(name, SET, { routerId: 'support', cacheWrites: { enabled: true, maxTokensPerMessage: 40 } })
    await call(name, SET, { routerId: 'support', quotaRate: { enabled: false } })
    expect(alertsOf('support')).toEqual({ quotaRate: { enabled: false, maxTokensPerHour: 500 }, cacheWrites: { enabled: true, maxTokensPerMessage: 40 } })
    await call(name, SET, { routerId: 'support', cacheWrites: { maxTokensPerMessage: 60 } })
    expect(alertsOf('support')).toEqual({ quotaRate: { enabled: false, maxTokensPerHour: 500 }, cacheWrites: { enabled: true, maxTokensPerMessage: 60 } })
    expect(routers[0]).toMatchObject({ policies: FULL_ROUTER.policies, tokens: FULL_ROUTER.tokens })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
    // Read back the same by get_router and list_routers.
    expect(JSON.parse((await call('admin', 'get_router', { routerId: 'support' })).text).usageAlerts).toEqual(alertsOf('support'))
    expect(JSON.parse((await call('admin', 'list_routers', {})).text).find((r: { id: string }) => r.id === 'support').usageAlerts).toEqual(alertsOf('support'))
    await call(name, SET, { routerId: 'support', quotaRate: null })
    expect(alertsOf('support')).toEqual({ cacheWrites: { enabled: true, maxTokensPerMessage: 60 } })
    const cleared = await call(name, SET, { routerId: 'support', cacheWrites: null })
    expect(JSON.parse(cleared.text)).toEqual({ routerId: 'support', usageAlerts: null, revision: expect.any(String) })
    expect(alertsOf('support')).toBeUndefined()
    expect(JSON.parse((await call('admin', 'get_router', { routerId: 'support' })).text).usageAlerts).toBeNull()
  })

  it('get_usage_summary states the saved alerts from GET /api/usage?cacheQuota=1', async () => {
    routers[0]!['usageAlerts'] = { quotaRate: { enabled: true, maxTokensPerHour: 500 } }
    const summary = JSON.parse((await call('viewer', 'get_usage_summary', { routerId: 'support' })).text)
    // The call's connection is not configured here: unclassified, so under the threshold the state is not known.
    expect(summary.cacheQuota.usageAlerts).toEqual({ support: { quotaRate: { enabled: true, threshold: 500, value: 0, exceeded: null } } })
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read', 'viewer-write'])('%s cannot set them: not listed, call refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 1 } })
    expect(res.isError).toBe(true)
    untouched()
  })

  it.each([
    [{ routerId: 'support' }, 'Give quotaRate and/or cacheWrites'],
    [{ routerId: 'support', quotaRate: { enabled: true } }, 'quotaRate.maxTokensPerHour is required'],
    [{ routerId: 'support', cacheWrites: { enabled: true, maxTokensPerMessage: 0 } }, 'usageAlerts.cacheWrites.maxTokensPerMessage'],
    [{ routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 1.5 } }, 'usageAlerts.quotaRate.maxTokensPerHour'],
    [{ routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 1, perDay: 1 } }, 'usageAlerts.quotaRate'],
    [{ routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 1 }, revision: 'stale' }, 'revision'],
    [{ routerId: 'ghost', quotaRate: null }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })

  it('off without a saved threshold is no alert, not an error; a null threshold is refused', async () => {
    const off = await call('admin-write', SET, { routerId: 'support', cacheWrites: { enabled: false } })
    expect(off.isError).toBe(false)
    expect(alertsOf('support')).toBeUndefined()
    await call('admin-write', SET, { routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 500 } })
    const nulled = await call('admin-write', SET, { routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: null } })
    expect(nulled.isError).toBe(true)
    expect(nulled.text).toContain('usageAlerts.quotaRate.maxTokensPerHour')
    expect(alertsOf('support')).toEqual({ quotaRate: { enabled: true, maxTokensPerHour: 500 } })
  })

  it('refuses a router of another kind and writes nothing', async () => {
    routers[0]!['kind'] = 'orchestrator'
    const res = await call('admin-write', SET, { routerId: 'support', quotaRate: { enabled: true, maxTokensPerHour: 1 } })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('usageAlerts only applies to routers of kind router')
    untouched()
  })
})

describe('get_router_cache_settings and set_router_cache_settings (ROUT-1070)', () => {
  const READ = 'get_router_cache_settings'
  const SET = 'set_router_cache_settings'
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone(ROUTERS) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const stored = () => routers.find((r) => r.id === 'support')!
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it('both are listed for a token with router:write, optimizers:manage and router:read', async () => {
    expect(await listed('admin-cache')).toEqual(expect.arrayContaining([READ, SET]))
  })

  it.each(['admin', 'operator', 'viewer', 'viewer-write'])('%s without the write permission in force never sees the write', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'support', inhibitCostlierModels: true })
    expect(res.isError).toBe(true)
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'forbidden' })
    untouched()
  })

  it.each(['admin', 'operator', 'viewer'])('%s reads the settings, without secrets', async (name) => {
    const res = await call(name, READ, { routerId: 'support' })
    expect(res.text).not.toMatch(/^\d{3} /)
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ inhibitCacheRewrites: false, inhibitCostlierModels: false, models: [{ modelId: 'openai/gpt-4o', hasPromptCache: null }] })
    expectNoSecrets(res.text)
  })

  it('the read is neither listed nor callable without router:read', async () => {
    expect(await listed('blind')).not.toContain(READ)
    expect((await call('blind', READ, { routerId: 'support' })).text).toContain('router:read')
  })

  it('a router outside the token scope is not found, for read and write', async () => {
    expect((await call('assigned', READ, { routerId: 'support' })).text).toContain('not accessible')
  })

  it('sets both, shows them on GET /api/routers/:id and on the read, and audits', async () => {
    const res = await call('admin-cache', SET, { routerId: 'support', inhibitCacheRewrites: true, inhibitCostlierModels: true })
    expect(JSON.parse(res.text)).toEqual({ routerId: 'support', inhibitCacheRewrites: true, inhibitCostlierModels: true, revision: expect.any(String) })
    expect(stored()).toMatchObject({ inhibitCacheRewrites: true, inhibitCostlierModels: true, models: FULL_ROUTER.models, policies: FULL_ROUTER.policies })
    expect(JSON.parse((await call('admin-cache', 'get_router_config', { routerId: 'support' })).text)).toMatchObject({ inhibitCacheRewrites: true })
    expect(JSON.parse((await call('admin-cache', READ, { routerId: 'support' })).text)).toMatchObject({ inhibitCacheRewrites: true, inhibitCostlierModels: true })
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
  })

  it('router:write alone changes the price ceiling only', async () => {
    const res = await call('operator-write', SET, { routerId: 'support', inhibitCostlierModels: true })
    expect(JSON.parse(res.text)).toMatchObject({ inhibitCostlierModels: true, inhibitCacheRewrites: false })
  })

  it.each([
    { inhibitCacheRewrites: true },
    { inhibitCacheRewrites: false, inhibitCostlierModels: true },
  ])('without optimizers:manage %j is refused naming the permission, nothing written', async (args) => {
    const res = await call('operator-write', SET, { routerId: 'support', ...args })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('403')
    expect(res.text).toContain('optimizers:manage')
    untouched()
  })

  it.each([
    [{ routerId: 'support' }, 'Nothing was changed'],
    [{ routerId: 'support', inhibitCostlierModels: 'yes' }, 'inhibitCostlierModels'],
    [{ routerId: 'ghost', inhibitCostlierModels: true }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-cache', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })
})

describe('auxiliaryRequests: list_routers, get_router and set_auxiliary_requests (ROUT-1220)', () => {
  const SET = 'set_auxiliary_requests'
  const MODELS = { enabled: true, serveWith: 'models', modelIds: ['ds-chat'] }
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone(ROUTERS) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const stored = () => routers.find((r) => r.id === 'support')!
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it('is listed for router:write only, never for a viewer or a token without the write scope', async () => {
    expect(await listed('admin-write')).toContain(SET)
    expect(await listed('operator-write')).toContain(SET)
    expect(await listed('viewer-write')).not.toContain(SET)
    expect(await listed('admin')).not.toContain(SET)
  })

  it('viewer with a write scope is refused (403 in force), audited, nothing written', async () => {
    const res = await call('viewer-write', SET, { routerId: 'support', auxiliaryRequests: MODELS })
    expect(res.isError).toBe(true)
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'forbidden' })
    untouched()
  })

  it.each(['admin-write', 'operator-write'])('%s sets and clears it; list_routers and get_router show the same value (null when off)', async (name) => {
    expect(JSON.parse((await call('admin-write', 'get_router', { routerId: 'support' })).text).auxiliaryRequests).toBeNull()
    const set = await call(name, SET, { routerId: 'support', auxiliaryRequests: MODELS })
    expect(set.isError).toBe(false)
    expect(JSON.parse(set.text)).toEqual({ routerId: 'support', auxiliaryRequests: MODELS, revision: expect.any(String) })
    expect(stored().auxiliaryRequests).toEqual(MODELS)
    expect(JSON.parse((await call('admin-write', 'get_router', { routerId: 'support' })).text).auxiliaryRequests).toEqual(MODELS)
    const listedRouters = JSON.parse((await call('admin-write', 'list_routers', {})).text)
    expect(listedRouters.find((r: { id: string }) => r.id === 'support').auxiliaryRequests).toEqual(MODELS)
    expect(listedRouters.find((r: { id: string }) => r.id === 'research').auxiliaryRequests).toBeNull()
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
    const cleared = await call(name, SET, { routerId: 'support', auxiliaryRequests: null })
    expect(JSON.parse(cleared.text)).toEqual({ routerId: 'support', auxiliaryRequests: null, revision: expect.any(String) })
    expect(stored()).not.toHaveProperty('auxiliaryRequests')
  })

  it('a token without router:read does not see the field', async () => {
    expect(await listed('blind')).not.toContain('get_router')
    expect((await call('blind', 'get_router', { routerId: 'support' })).isError).toBe(true)
  })

  it.each([
    [{ routerId: 'support' }, 'Nothing was changed'],
    [{ routerId: 'support', auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['ds-emb'] } }, 'auxiliaryRequests.modelIds[0]'],
    [{ routerId: 'support', auxiliaryRequests: { enabled: true, serveWith: 'models' } }, 'auxiliaryRequests.modelIds'],
    [{ routerId: 'support', auxiliaryRequests: { enabled: true, serveWith: 'everyone' } }, 'auxiliaryRequests.serveWith'],
    [{ routerId: 'ghost', auxiliaryRequests: MODELS }, 'not accessible'],
  ])('refuses %j with the API error and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })
})

describe('get_router_routing and set_routing_models (ROUT-1119)', () => {
  const READ = 'get_router_routing'
  const SET = 'set_routing_models'
  const llm = (config: Record<string, unknown>, enabled = true) => ({ id: 'llm1', type: 'llm', enabled, config })
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone([
      ...ROUTERS,
      { id: 'smart', name: 'smart', members: [], models: [{ modelId: 'openai/gpt-4o' }], tokens: [], routingModelId: 'openai/gpt-4o-mini', fallbackRoutingModelIds: ['old/reserve'], policies: [{ type: 'cheapest', enabled: true }, llm({ routingModelId: 'own/main' })] },
      { id: 'off', name: 'off', members: [], models: [], tokens: [], policies: [llm({}, false)] },
      { id: 'bound', name: 'bound', members: [], models: [], tokens: [], routingProfileId: 'balanced', policies: [llm({})] },
    ]) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    // The route checks that routing models are in the registry: these instances make the ids below real.
    const instances = ['new/main', 'm/1', 'a/1', 'b/2'].map((id) => ({ id, connectionId: 'c-key', modelId: id }))
    const read = (async (key: string) => key === 'routers' ? routers : key === 'instances' ? instances : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const stored = (id: string) => routers.find((r) => r.id === id)!
  const llmOf = (id: string) => ((stored(id).policies as Array<{ type: string; config: Record<string, unknown> }>).find((p) => p.type === 'llm')!).config
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it('set_routing_models on a router holding a legacy inertia returns the API 400 on its mode, revision unchanged (ROUT-1270)', async () => {
    (stored('smart').policies as unknown[]).push({ type: 'inertia', enabled: true, config: { ttlMinutes: 5 } })
    const before = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'smart' })).text).revision
    const res = await call('admin-write', SET, { routerId: 'smart', timeoutMs: 4000 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('policies[2].config.mode')
    // The route checks inside the config lock and aborts: the stored router does not change.
    expect(llmOf('smart')).toEqual({ routingModelId: 'own/main' })
    expect(JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'smart' })).text).revision).toBe(before)
  })

  it.each(['admin', 'operator', 'viewer', 'admin-read'])('%s reads the effective routing with its source', async (name) => {
    const res = await call(name, READ, { routerId: 'smart' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ routerId: 'smart', llmRouting: { model: 'own/main', fallbackModelIds: ['old/reserve'], source: 'policy' } })
    expectNoSecrets(res.text)
  })

  it('shows a disabled llm policy as llmPolicy and no llmRouting', async () => {
    const body = JSON.parse((await call('admin', READ, { routerId: 'off' })).text)
    expect(body).not.toHaveProperty('llmRouting')
    expect(body.llmPolicy).toMatchObject({ enabled: false, fallbackModelIds: [] })
  })

  it('the read is neither listed nor callable without router:read', async () => {
    expect(await listed('blind')).not.toContain(READ)
    expect((await call('blind', READ, { routerId: 'smart' })).text).toContain('router:read')
  })

  it.each(['admin', 'operator', 'viewer', 'viewer-write'])('%s cannot write: not listed, refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'smart', model: 'x/y' })
    expect(res.isError).toBe(true)
    untouched()
  })

  it.each(['admin-write', 'operator-write'])('%s with router:write sets model, reserves and timeout on the policy and audits', async (name) => {
    expect(await listed(name)).toContain(SET)
    const res = await call(name, SET, { routerId: 'smart', model: 'new/main', fallbackModelIds: ['a/1', 'b/2', 'a/1'], timeoutMs: 4000 })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ routerId: 'smart', enabled: true, model: 'new/main', fallbackModelIds: ['a/1', 'b/2'], timeoutMs: 4000, source: 'policy', revision: expect.any(String) })
    expect(llmOf('smart')).toEqual({ routingModelId: 'new/main', fallbackModelIds: ['a/1', 'b/2'], timeoutMs: 4000 })
    // The router default and the other policies stay as they were.
    expect(stored('smart')).toMatchObject({ routingModelId: 'openai/gpt-4o-mini', fallbackRoutingModelIds: ['old/reserve'], policies: [{ type: 'cheapest' }, { type: 'llm' }] })
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
  })

  it('keeps what is not given, clears the reserves with [] and the timeout with null, and never switches the policy on', async () => {
    await call('admin-write', SET, { routerId: 'off', model: 'm/1', timeoutMs: 2000 })
    await call('admin-write', SET, { routerId: 'off', fallbackModelIds: [] })
    expect(llmOf('off')).toEqual({ routingModelId: 'm/1', timeoutMs: 2000, fallbackModelIds: [] })
    await call('admin-write', SET, { routerId: 'off', timeoutMs: null })
    expect(llmOf('off')).toEqual({ routingModelId: 'm/1', fallbackModelIds: [] })
    expect((stored('off').policies as Array<{ enabled: boolean }>)[0]!.enabled).toBe(false)
  })

  it.each([
    [{ routerId: 'smart' }, 'Nothing was changed'],
    [{ routerId: 'smart', model: '' }, 'model'],
    [{ routerId: 'smart', fallbackModelIds: 'x' }, 'fallbackModelIds'],
    [{ routerId: 'smart', timeoutMs: 100 }, 'between 500 and 120000'],
    [{ routerId: 'support', model: 'x/y' }, 'no llm routing policy'],
    [{ routerId: 'bound', model: 'x/y' }, 'routing profile balanced'],
    [{ routerId: 'ghost', model: 'x/y' }, 'not accessible'],
    [{ routerId: 'smart', model: 'unknown/model' }, 'not in the model registry'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })
})

describe('set_inertia_policy (ROUT-1262)', () => {
  const SET = 'set_inertia_policy'
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone([
      ...ROUTERS,
      { id: 'sticky', name: 'sticky', members: [], models: [], tokens: [], policies: [{ type: 'cheapest', enabled: true }, { type: 'inertia', enabled: true, config: { mode: 'savings', ttlMinutes: 10 } }] },
      { id: 'bound', name: 'bound', members: [], models: [], tokens: [], routingProfileId: 'balanced', policies: [] },
      { id: 'orch', name: 'orch', kind: 'orchestrator', members: [], models: [], tokens: [] },
    ]) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const inertiaOf = (id: string) => (routers.find((r) => r.id === id)!.policies as Array<{ type: string }>).find((p) => p.type === 'inertia')
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it.each(['admin-write', 'operator-write'])('%s sets the numbers, keeps the rest, reads it back and audits', async (name) => {
    expect(await listed(name)).toContain(SET)
    const res = await call(name, SET, { routerId: 'sticky', fullStrengthTokens: 50000, expectedCalls: 3 })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ routerId: 'sticky', enabled: true, config: { mode: 'savings', ttlMinutes: 10, fullStrengthTokens: 50000, expectedCalls: 3 }, revision: expect.any(String) })
    const back = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'sticky' })).text)
    expect(back.policies).toEqual([{ type: 'cheapest', enabled: true }, { type: 'inertia', enabled: true, config: { mode: 'savings', ttlMinutes: 10, fullStrengthTokens: 50000, expectedCalls: 3 } }])
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
  })

  it('enabled false keeps the config, mode null removes the mode, null removes a number', async () => {
    await call('admin-write', SET, { routerId: 'sticky', enabled: false })
    expect(inertiaOf('sticky')).toEqual({ type: 'inertia', enabled: false, config: { mode: 'savings', ttlMinutes: 10 } })
    await call('admin-write', SET, { routerId: 'sticky', mode: null })
    expect(inertiaOf('sticky')).toEqual({ type: 'inertia', enabled: false, config: { ttlMinutes: 10 } })
    await call('admin-write', SET, { routerId: 'sticky', ttlMinutes: null })
    expect(inertiaOf('sticky')).toEqual({ type: 'inertia', enabled: false })
  })

  it('mode always: writes, and get_router_config reads it back (ROUT-1270)', async () => {
    const res = await call('admin-write', SET, { routerId: 'sticky', mode: 'always' })
    expect(res.isError).toBe(false)
    const back = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'sticky' })).text)
    expect(back.policies).toContainEqual({ type: 'inertia', enabled: true, config: { mode: 'always', ttlMinutes: 10 } })
  })

  it('refuses an enabled policy left without mode and writes nothing, revision unchanged (ROUT-1270)', async () => {
    const before = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'sticky' })).text).revision
    for (const args of [{ routerId: 'sticky', mode: null }, { routerId: 'research', enabled: true }, { routerId: 'research', enabled: true, ttlMinutes: 5 }]) {
      const res = await call('admin-write', SET, args)
      expect(res.isError).toBe(true)
      expect(res.text).toContain('config.mode: mode is required when the policy is enabled: always or savings')
      expect(res.text).toContain('Nothing was changed')
    }
    untouched()
    expect(JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'sticky' })).text).revision).toBe(before)
    // Off, a policy may lose its mode; switching it back on without one is refused.
    expect((await call('admin-write', SET, { routerId: 'sticky', enabled: false, mode: null })).isError).toBe(false)
    expect(inertiaOf('sticky')).toEqual({ type: 'inertia', enabled: false, config: { ttlMinutes: 10 } })
    expect((await call('admin-write', SET, { routerId: 'sticky', enabled: true })).text).toContain('mode is required')
  })

  describe('legacy entry enabled without mode (ROUT-1270)', () => {
    beforeEach(() => {
      routers.push({ id: 'legacy', name: 'legacy', members: [], models: [], tokens: [], policies: [{ type: 'inertia', enabled: true, config: { ttlMinutes: 10 } }] } as never)
    })
    it('a number alone is refused with required, nothing written', async () => {
      const res = await call('admin-write', SET, { routerId: 'legacy', ttlMinutes: 20 })
      expect(res.isError).toBe(true)
      expect(res.text).toContain('mode is required')
      untouched()
    })
    it('enabled false writes the entry off, still without mode', async () => {
      expect((await call('admin-write', SET, { routerId: 'legacy', enabled: false })).isError).toBe(false)
      expect(inertiaOf('legacy')).toEqual({ type: 'inertia', enabled: false, config: { ttlMinutes: 10 } })
    })
    it('mode always writes and keeps the saved number', async () => {
      expect((await call('admin-write', SET, { routerId: 'legacy', mode: 'always' })).isError).toBe(false)
      expect(inertiaOf('legacy')).toEqual({ type: 'inertia', enabled: true, config: { ttlMinutes: 10, mode: 'always' } })
    })
  })

  it('adds the policy at the end only when enabled is true', async () => {
    const res = await call('admin-write', SET, { routerId: 'research', enabled: true, mode: 'always' })
    expect(res.isError).toBe(false)
    expect(routers.find((r) => r.id === 'research')!.policies).toEqual([{ type: 'inertia', enabled: true, config: { mode: 'always' } }])
  })

  it('refuses a stale revision and writes nothing', async () => {
    const res = await call('admin-write', SET, { routerId: 'sticky', ttlMinutes: 20, revision: 'stale' })
    expect(res.isError).toBe(true)
    expect(inertiaOf('sticky')).toMatchObject({ config: { ttlMinutes: 10 } })
    untouched()
  })

  it.each([
    [{ routerId: 'sticky' }, 'Nothing was changed'],
    [{ routerId: 'sticky', ttlMinutes: 0 }, 'config.ttlMinutes: ttlMinutes must be between 1 and 60'],
    [{ routerId: 'sticky', fullStrengthTokens: 10 }, 'config.fullStrengthTokens: fullStrengthTokens must be between 1000 and 1000000'],
    [{ routerId: 'sticky', expectedCalls: 1.5 }, 'config.expectedCalls: expectedCalls must be a whole number'],
    [{ routerId: 'sticky', mode: 'bogus' }, 'config.mode: mode must be one of always, savings'],
    [{ routerId: 'sticky', enabled: 'yes' }, 'enabled must be true or false'],
    [{ routerId: 'research', mode: 'always' }, 'no inertia policy'],
    [{ routerId: 'research', enabled: false }, 'no inertia policy'],
    [{ routerId: 'bound', enabled: true }, 'routing profile balanced'],
    [{ routerId: 'orch', enabled: true }, 'orchestrator'],
    [{ routerId: 'ghost', enabled: true }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })

  it.each(['admin', 'operator', 'viewer', 'viewer-write'])('%s cannot write: not listed, refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'sticky', enabled: false })
    expect(res.isError).toBe(true)
    untouched()
  })
})

describe('set_quota_throttle_policy (ROUT-1374)', () => {
  const SET = 'set_quota_throttle_policy'
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone([
      ...ROUTERS,
      { id: 'slow', name: 'slow', members: [], models: [], tokens: [], policies: [{ type: 'cheapest', enabled: true }, { type: 'quota-throttle', enabled: true, config: { dayCap: 80, weeklyCap: 90 } }] },
      { id: 'bound', name: 'bound', members: [], models: [], tokens: [], routingProfileId: 'balanced', policies: [] },
      { id: 'orch', name: 'orch', kind: 'orchestrator', members: [], models: [], tokens: [] },
    ]) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'routers' ? routers : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const throttleOf = (id: string) => (routers.find((r) => r.id === id)!.policies as Array<{ type: string }>).find((p) => p.type === 'quota-throttle')
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it.each(['admin-write', 'operator-write'])('%s sets some fields, keeps the rest, reads it back and audits', async (name) => {
    expect(await listed(name)).toContain(SET)
    const res = await call(name, SET, { routerId: 'slow', nightCap: 50, timezone: 'Europe/Rome', kinds: ['weekly'], rateControl: false })
    expect(res.isError).toBe(false)
    const config = { dayCap: 80, weeklyCap: 90, nightCap: 50, timezone: 'Europe/Rome', kinds: ['weekly'], rateControl: false }
    expect(JSON.parse(res.text)).toEqual({ routerId: 'slow', enabled: true, config, revision: expect.any(String) })
    const back = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'slow' })).text)
    expect(back.policies).toEqual([{ type: 'cheapest', enabled: true }, { type: 'quota-throttle', enabled: true, config }])
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
  })

  it('enabled false keeps the config, null removes a field, and an empty config is not stored', async () => {
    await call('admin-write', SET, { routerId: 'slow', enabled: false })
    expect(throttleOf('slow')).toEqual({ type: 'quota-throttle', enabled: false, config: { dayCap: 80, weeklyCap: 90 } })
    await call('admin-write', SET, { routerId: 'slow', dayCap: null })
    expect(throttleOf('slow')).toEqual({ type: 'quota-throttle', enabled: false, config: { weeklyCap: 90 } })
    await call('admin-write', SET, { routerId: 'slow', weeklyCap: null })
    expect(throttleOf('slow')).toEqual({ type: 'quota-throttle', enabled: false })
  })

  it('adds the policy at the end only when enabled is true, without a config of its own', async () => {
    expect((await call('admin-write', SET, { routerId: 'research', dayCap: 80 })).text).toContain('no quota-throttle policy')
    const res = await call('admin-write', SET, { routerId: 'research', enabled: true })
    expect(res.isError).toBe(false)
    expect(routers.find((r) => r.id === 'research')!.policies).toEqual([{ type: 'quota-throttle', enabled: true }])
  })

  it('refuses a stale revision and writes nothing', async () => {
    const res = await call('admin-write', SET, { routerId: 'slow', dayCap: 20, revision: 'stale' })
    expect(res.isError).toBe(true)
    expect(throttleOf('slow')).toMatchObject({ config: { dayCap: 80 } })
    untouched()
  })

  it.each([
    [{ routerId: 'slow' }, 'Nothing was changed'],
    [{ routerId: 'slow', dayCap: 101 }, 'config.dayCap: dayCap must be between 0 and 100'],
    [{ routerId: 'slow', soft: 0.96 }, 'config.soft: soft must be lower than hard'],
    [{ routerId: 'slow', nightStart: 22.5 }, 'config.nightStart: nightStart must be a whole hour'],
    [{ routerId: 'slow', timezone: 'Mars/Base' }, 'config.timezone: unknown timezone'],
    [{ routerId: 'slow', kinds: ['x'] }, 'config.kinds[0]: invalid window kind "x"'],
    [{ routerId: 'slow', rateFloor: 'yes' }, 'config.rateFloor: rateFloor must be true or false'],
    [{ routerId: 'slow', enabled: 'yes' }, 'enabled must be true or false'],
    [{ routerId: 'bound', enabled: true }, 'routing profile balanced'],
    [{ routerId: 'orch', enabled: true }, 'orchestrator'],
    [{ routerId: 'ghost', enabled: true }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-write', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })

  it.each(['admin', 'operator', 'viewer', 'viewer-write'])('%s cannot write: not listed, refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'slow', enabled: false })
    expect(res.isError).toBe(true)
    untouched()
  })
})

describe('set_profile_policy (ROUT-1216)', () => {
  const SET = 'set_profile_policy'
  const USER_PROFILE = { id: 'prof-1', kind: 'routing', version: 1, label: 'My Custom', builtin: false, baseId: 'auto', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'next-best' }
  const OPT_PROFILE = { id: 'opt-1', kind: 'optimizer', version: 1, label: 'Opt', builtin: false, optimizers: { steps: [] } }
  let profiles: Array<Record<string, unknown>>
  beforeEach(() => {
    profiles = structuredClone([USER_PROFILE, OPT_PROFILE])
    const baseRead = vi.mocked(readConfig).getMockImplementation()!
    const read = (async (key: string) => key === 'profiles' ? profiles : baseRead(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    const baseWrite = vi.mocked(writeConfig).getMockImplementation()!
    vi.mocked(writeConfig).mockImplementation((async (key: string, value: never) => {
      if (key === 'profiles') profiles = structuredClone(value) as never
      return baseWrite(key as never, value)
    }) as never)
    // PATCH /api/profiles/:id writes under updateConfig (ROUT-1236): through the read and write above.
    vi.mocked(updateConfig).mockImplementation(updateConfigVia(vi.mocked(readConfig) as never, vi.mocked(writeConfig) as never) as never)
  })
  const stored = () => profiles.find((p) => p.id === 'prof-1')!
  const untouched = () => expect(writeConfig).not.toHaveBeenCalledWith('profiles', expect.anything())

  it('enables inertia mode always on a user profile, reads it back and audits', async () => {
    const res = await call('admin-profiles', SET, { profileId: 'prof-1', type: 'inertia', enabled: true, config: { mode: 'always' } })
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body).toMatchObject({ profileId: 'prof-1', version: 2 })
    expect(body.policies).toContainEqual({ type: 'inertia', enabled: true, config: { mode: 'always' } })
    expect(stored().version).toBe(2)
    const back = JSON.parse((await call('admin-profiles', 'get_profile', { id: 'prof-1' })).text)
    expect(back.policies).toContainEqual({ type: 'inertia', enabled: true, config: { mode: 'always' } })
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
  })

  it('refuses an enabled inertia left without mode, config mode null included, and writes nothing (ROUT-1270)', async () => {
    const cases = [
      { profileId: 'prof-1', type: 'inertia', enabled: true },
      { profileId: 'prof-1', type: 'inertia', enabled: true, config: { ttlMinutes: 5 } },
      { profileId: 'prof-1', type: 'inertia', enabled: true, config: { mode: null } },
    ]
    for (const args of cases) {
      const res = await call('admin-profiles', SET, args)
      expect(res.isError).toBe(true)
      expect(res.text).toContain('config.mode: mode is required when the policy is enabled: always or savings')
      expect(res.text).toContain('Nothing was changed')
    }
    untouched()
    expect(stored().version).toBe(1)
  })

  it('a stored inertia without mode can be disabled, not re-enabled without a mode (ROUT-1270)', async () => {
    profiles[0]!.policies = [{ type: 'inertia', enabled: false, config: { ttlMinutes: 5 } }]
    expect((await call('admin-profiles', SET, { profileId: 'prof-1', type: 'inertia', enabled: true })).text).toContain('mode is required')
    untouched()
    const ok = await call('admin-profiles', SET, { profileId: 'prof-1', type: 'inertia', enabled: true, config: { mode: 'savings' } })
    expect(ok.isError).toBe(false)
    expect(stored().policies).toEqual([{ type: 'inertia', enabled: true, config: { mode: 'savings' } }])
  })

  it('changing another policy of a profile holding a legacy inertia returns the API 400 on its mode, version unchanged (ROUT-1270)', async () => {
    profiles[0]!.policies = [{ type: 'health', enabled: true }, { type: 'inertia', enabled: true, config: { ttlMinutes: 5 } }]
    const res = await call('admin-profiles', SET, { profileId: 'prof-1', type: 'health', enabled: false })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('policies[1].config.mode')
    untouched()
    expect(stored().version).toBe(1)
  })

  it('writes a valid quota-throttle config on a profile (ROUT-1374)', async () => {
    const res = await call('admin-profiles', SET, { profileId: 'prof-1', type: 'quota-throttle', enabled: true, config: { dayCap: 80, weeklyCap: 90 } })
    expect(res.isError).toBe(false)
    expect(stored().policies).toContainEqual({ type: 'quota-throttle', enabled: true, config: { dayCap: 80, weeklyCap: 90 } })
  })

  it('disables a policy and keeps its config', async () => {
    await call('admin-profiles', SET, { profileId: 'prof-1', type: 'inertia', enabled: true, config: { mode: 'always' } })
    const res = await call('admin-profiles', SET, { profileId: 'prof-1', type: 'inertia', enabled: false })
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.version).toBe(3)
    expect(body.policies).toContainEqual({ type: 'inertia', enabled: false, config: { mode: 'always' } })
  })

  it.each([
    [{ profileId: 'prof-1', type: 'inertia', enabled: true, config: { mode: 'bogus' } }, 'config.mode: mode must be one of always, savings'],
    [{ profileId: 'prof-1', type: 'window-pacing', enabled: true, config: { gain: -1, gian: 1 } }, 'config.gain: gain must be between 0.1 and 10'],
    [{ profileId: 'prof-1', type: 'quota-throttle', enabled: true, config: { dayCap: 101, cap: 1 } }, 'config.dayCap: dayCap must be between 0 and 100'],
    [{ profileId: 'prof-1', type: 'quota-throttle', enabled: true, config: { soft: 0.96 } }, 'config.soft: soft must be lower than hard'],
    [{ profileId: 'prof-1', type: 'bogus', enabled: true }, 'Unknown policy type "bogus"'],
    [{ profileId: 'ghost', type: 'health', enabled: true }, 'not found'],
    [{ profileId: 'opt-1', type: 'health', enabled: true }, 'routing profiles only'],
    [{ profileId: 'auto', type: 'inertia', enabled: true, config: { mode: 'always' } }, 'built-in'],
  ])('refuses %j with a clear message and changes nothing', async (args, text) => {
    const res = await call('admin-profiles', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    expect(res.text).toContain('Nothing was changed')
    untouched()
  })

  it('is neither listed nor callable without the profiles:manage scope', async () => {
    expect(await listed('admin')).not.toContain(SET)
    expect((await call('admin', SET, { profileId: 'prof-1', type: 'health', enabled: true })).text).toContain('no explicit permission scope')
    expect(await listed('viewer-write')).not.toContain(SET)
    expect((await call('viewer-write', SET, { profileId: 'prof-1', type: 'health', enabled: true })).isError).toBe(true)
    untouched()
  })
})

describe('router revision on MCP (ROUT-1228)', () => {
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone([
      ...ROUTERS,
      { id: 'smart', name: 'smart', kind: 'router', members: [], tokens: [], models: [{ modelId: 'openai/gpt-4o' }, { modelId: 'own/main' }], policies: [{ id: 'llm1', type: 'llm', enabled: true, config: { routingModelId: 'own/main' } }],
        callConfig: { enabled: true, policies: [], tiers: {} } },
    ]) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    const instances = ['own/main', 'openai/gpt-4o'].map((id) => ({ id, connectionId: 'c-key', modelId: id }))
    const read = (async (key: string) => key === 'routers' ? routers : key === 'instances' ? instances : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const stored = () => routers.find((r) => r.id === 'smart')!
  const current = () => routerRevision(stored() as never)
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  // Every MCP tool that changes an existing router, with a valid change of its own.
  const WRITERS: Array<[string, object]> = [
    ['update_router_config', { quotaPriority: true }],
    ['reorder_router_models', { modelIds: ['own/main', 'openai/gpt-4o'] }],
    ['set_router_quota_last_resort', { enabled: true }],
    ['set_router_forward_unreadable', { enabled: true }],
    ['set_router_fixed_effort', { enabled: true }],
    ['set_router_quota_consumption_alert', { enabled: true, tokensPerHour: 1000 }],
    ['set_usage_alerts', { quotaRate: { enabled: true, maxTokensPerHour: 1000 } }],
    ['set_router_cache_settings', { inhibitCostlierModels: true }],
    ['set_auxiliary_requests', { auxiliaryRequests: { enabled: true, serveWith: 'client-model' } }],
    ['set_routing_models', { timeoutMs: 4000 }],
    ['set_inertia_policy', { enabled: true, mode: 'always' }],
    ['set_quota_throttle_policy', { enabled: true, dayCap: 80 }],
  ]

  it('list_routers and get_router carry the revision GET /api/routers answers', async () => {
    const fromApi = JSON.parse((await call('admin-write', 'get_router_config', { routerId: 'smart' })).text).revision
    expect(fromApi).toBe(current())
    expect(JSON.parse((await call('admin-write', 'get_router', { routerId: 'smart' })).text).revision).toBe(fromApi)
    const listedRouters = JSON.parse((await call('admin-write', 'list_routers', {})).text)
    expect(listedRouters.find((r: { id: string }) => r.id === 'smart').revision).toBe(fromApi)
  })

  it('update_router_config with the current revision writes and answers the new one in the router', async () => {
    const before = current()
    const res = await call('admin-write', 'update_router_config', { routerId: 'smart', quotaPriority: true, revision: before })
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.router).toMatchObject({ id: 'smart', quotaPriority: true })
    expect(body.router.revision).toBe(current())
    expect(body.router.revision).not.toBe(before)
  })

  it('update_router_config twice with the same revision writes once: the second is a revision_conflict with the current revision', async () => {
    const before = current()
    await call('admin-write', 'update_router_config', { routerId: 'smart', quotaPriority: true, revision: before })
    const snapshot = structuredClone(stored())
    const res = await call('admin-write', 'update_router_config', { routerId: 'smart', keepModelInToolLoop: true, revision: before })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('409 revision_conflict')
    expect(res.text).toContain(current())
    expect(stored()).toEqual(snapshot)
  })

  it.each(WRITERS)('%s refuses a stale revision with revision_conflict and writes nothing', async (tool, args) => {
    const res = await call('admin-write', tool, { routerId: 'smart', ...args, revision: 'stale0000000000' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('revision_conflict')
    expect(res.text).toContain(current())
    untouched()
  })

  it.each(WRITERS)('%s writes with the current revision, or without one, and answers the new revision', async (tool, args) => {
    const withRevision = await call('admin-write', tool, { routerId: 'smart', ...args, revision: current() })
    expect(withRevision.isError).toBe(false)
    // update_router_config answers the whole router, the revision inside it.
    const revisionOf = (text: string) => JSON.parse(text).revision ?? JSON.parse(text).router.revision
    expect(revisionOf(withRevision.text)).toBe(current())
    const without = await call('admin-write', tool, { routerId: 'smart', ...args })
    expect(without.isError).toBe(false)
    expect(revisionOf(without.text)).toBe(current())
  })

  it.each(WRITERS)('%s refuses a revision that is not a string, nothing written', async (tool, args) => {
    const res = await call('admin-write', tool, { routerId: 'smart', ...args, revision: 7 })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('revision')
    untouched()
  })

  it.each(WRITERS)('%s without router:write is a permission error even with the right revision, never a conflict', async (tool, args) => {
    for (const name of ['viewer-write', 'admin-read']) {
      const res = await call(name, tool, { routerId: 'smart', ...args, revision: current() })
      expect(res.isError).toBe(true)
      expect(res.text).not.toContain('revision_conflict')
      expect(res.text).toMatch(/router:write|[Ff]orbidden|not allowed|permission/)
    }
    untouched()
  })

  it.each(WRITERS)('%s cannot reach a router outside the owner assignment', async (tool, args) => {
    const res = await call('assigned', tool, { routerId: 'smart', ...args, revision: current() })
    expect(res.isError).toBe(true)
    expect(res.text).not.toContain('revision_conflict')
    untouched()
  })
})

describe('set_summary_fallback_models (ROUT-1042)', () => {
  const SET = 'set_summary_fallback_models'
  let routers: Array<Record<string, unknown> & { id: string }>
  beforeEach(() => {
    routers = structuredClone([
      ...ROUTERS,
      { id: 'sum', name: 'sum', members: [], models: [], tokens: [], compactor: { enabled: true, mode: 'if-needed', targetPercent: 70, summaryModelId: 'sum/main', policies: [{ id: 'llm-summary', enabled: true }] } },
      { id: 'nocomp', name: 'nocomp', members: [], models: [], tokens: [] },
    ]) as never
    const base = vi.mocked(readConfig).getMockImplementation()!
    // The route checks that summary models are in the registry: these instances make the ids below real.
    const instances = ['sum/main', 'sum/r1', 'sum/r2'].map((id) => ({ id, connectionId: 'c-key', modelId: id }))
    const read = (async (key: string) => key === 'routers' ? routers : key === 'instances' ? instances : base(key as never)) as never
    vi.mocked(readConfig).mockImplementation(read)
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const next = await mutate(await (read as unknown as (k: string) => Promise<unknown>)(key))
      if (key === 'routers') routers = next as never
      return next
    }) as never)
  })
  const stored = (id: string) => routers.find((r) => r.id === id)!
  const compactorOf = (id: string) => (stored(id) as { compactor?: Record<string, unknown> }).compactor
  const untouched = () => expect(updateConfig).not.toHaveBeenCalledWith('routers', expect.anything())

  it('with router:write and optimizers:manage sets the reserves, shows them on get_router_config, and audits', async () => {
    expect(await listed('admin-cache')).toContain(SET)
    const res = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1', 'sum/r2'] })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ routerId: 'sum', summaryModelId: 'sum/main', summaryFallbackModelIds: ['sum/r1', 'sum/r2'] })
    expect(compactorOf('sum')).toMatchObject({ summaryModelId: 'sum/main', summaryFallbackModelIds: ['sum/r1', 'sum/r2'], policies: [{ id: 'llm-summary', enabled: true }] })
    // The rest of the router stays as it was.
    expect(stored('sum')).toMatchObject({ id: 'sum', models: [], tokens: [] })
    expect(JSON.parse((await call('admin-cache', 'get_router_config', { routerId: 'sum' })).text)).toMatchObject({ compactor: { summaryFallbackModelIds: ['sum/r1', 'sum/r2'] } })
    expect(actions(`mcp:${SET}`)[0]).toMatchObject({ result: 'success' })
    expect(actions('router:update')[0]).toMatchObject({ result: 'success' })
    expectNoSecrets(res.text)
  })

  it('checks the revision like every router writer: stale is a revision_conflict, current or none writes and answers the new one, not a string is refused', async () => {
    const current = () => routerRevision(stored('sum') as never)
    const stale = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1'], revision: 'stale0000000000' })
    expect(stale.isError).toBe(true)
    expect(stale.text).toContain('revision_conflict')
    expect(stale.text).toContain(current())
    const notString = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1'], revision: 7 })
    expect(notString.isError).toBe(true)
    expect(notString.text).toContain('revision')
    untouched()
    const ok = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1'], revision: current() })
    expect(ok.isError).toBe(false)
    expect(JSON.parse(ok.text).revision).toBe(current())
    const without = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r2'] })
    expect(JSON.parse(without.text).revision).toBe(current())
  })

  it('deduplicates the list, in the order given', async () => {
    const res = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r2', 'sum/r1', 'sum/r2'] })
    expect(res.isError).toBe(false)
    expect(compactorOf('sum')).toMatchObject({ summaryFallbackModelIds: ['sum/r2', 'sum/r1'] })
  })

  it('[] clears the reserves and keeps the summary model', async () => {
    const res = await call('admin-cache', SET, { routerId: 'sum', summaryFallbackModelIds: [] })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ routerId: 'sum', summaryModelId: 'sum/main', summaryFallbackModelIds: [] })
    expect(compactorOf('sum')).toMatchObject({ summaryModelId: 'sum/main', summaryFallbackModelIds: [] })
  })

  it('without optimizers:manage it is refused naming both permissions and the token scope to create, nothing written', async () => {
    expect(await listed('admin-write')).toContain(SET)
    const res = await call('admin-write', SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1'] })
    expect(res.isError).toBe(true)
    expect(res.text).toContain(`Permission denied: optimizers:manage is also required to call ${SET}`)
    expect(res.text).toContain('--scope router:write,optimizers:manage')
    untouched()
    expect(actions('router:update')).toHaveLength(0)
  })

  it.each(['admin', 'admin-read', 'viewer-write'])('%s cannot write: not listed, refused, nothing written', async (name) => {
    expect(await listed(name)).not.toContain(SET)
    const res = await call(name, SET, { routerId: 'sum', summaryFallbackModelIds: ['sum/r1'] })
    expect(res.isError).toBe(true)
    untouched()
  })

  it.each([
    [{ routerId: 'sum' }, 'Nothing was changed'],
    [{ routerId: 'sum', summaryFallbackModelIds: 'x' }, 'summaryFallbackModelIds'],
    [{ routerId: 'sum', summaryFallbackModelIds: [''] }, 'summaryFallbackModelIds'],
    [{ routerId: 'nocomp', summaryFallbackModelIds: ['sum/r1'] }, 'no compactor'],
    [{ routerId: 'ghost', summaryFallbackModelIds: ['sum/r1'] }, 'not accessible'],
  ])('refuses %j and writes nothing', async (args, text) => {
    const res = await call('admin-cache', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain(text)
    untouched()
  })

  it.each([
    [{ routerId: 'sum', summaryFallbackModelIds: ['unknown/model'] }, 'unknown model'],
    [{ routerId: 'sum', summaryFallbackModelIds: ['sum/main'] }, 'must not repeat'],
  ])('the route refuses %j with its own error, nothing written', async (args, text) => {
    const res = await call('admin-cache', SET, args)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('400')
    expect(res.text).toContain(text)
    untouched()
  })
})

describe('list_requests and get_request (ROUT-1097)', () => {
  const iso = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 1, h, m)).toISOString()
  const TRACE = [
    { type: 'router:scores', scores: { 'openai/gpt-4o': 0.8, 'openai/gpt-4o-mini': 0.3 } },
    { type: 'model:call', content: { messages: 'SECRET PROMPT TEXT' } },
  ]
  const rec = (id: string, over: Record<string, unknown> = {}) => ({
    id, routerId: 'support', modelId: 'openai/gpt-4o', timestamp: iso(10), inputTokens: 100, outputTokens: 10, outcome: 'success',
    cost: 0.01, latencyMs: 50, callType: 'completion', requestType: 'chat', ...over,
  })
  const usage = [
    rec('a', { timestamp: iso(9), traceId: 't-a', trace: TRACE, cachedInputTokens: 40, cacheCreationInputTokens: 0, ttftMs: 20, sessionId: 's1', endUserId: 'u1' }),
    rec('b', { timestamp: iso(10, 30), traceId: 't-b', cost: null, outcome: 'error', modelId: 'openai/gpt-4o-mini', tokenId: 'rt1', experimentId: 'e1', experimentVariantId: 'v1', experimentPick: 'sticky_kept' }),
    rec('b2', { timestamp: iso(10, 31), traceId: 't-b', callType: 'routing', modelId: 'openai/gpt-4o-mini' }),
    rec('c', { timestamp: iso(11), routerId: 'research', requestType: 'embedding' }), // no trace, no traceId
    rec('d', { timestamp: iso(12) }),
    rec('e', { timestamp: iso(13), ttftMs: 50 }), // old non-streamed record: ttft = latency
  ]
  const DAY = { from: '2026-12-01', to: '2026-12-01' }
  const list = async (name: string, args: object = {}) => {
    const res = await call(name, 'list_requests', { ...DAY, ...args })
    return { ...res, body: res.isError ? null : JSON.parse(res.text) }
  }
  const ids = (b: { records: Array<{ id: string }> }) => b.records.map((r) => r.id)

  beforeEach(() => {
    const base = vi.mocked(readConfig).getMockImplementation()!
    vi.mocked(readConfig).mockImplementation((async (key: string) =>
      key === 'usage' ? structuredClone(usage) : key === 'instances' ? [] : base(key as never)) as never)
  })

  describe('forwardedUnread (RLY-703)', () => {
    const marked = [
      rec('u', { timestamp: iso(14), traceId: 't-u', forwardedUnread: 'token_input', requestType: 'embedding' }),
      rec('x', { timestamp: iso(15), traceId: 't-x', forwardedUnread: 'token_input', outcome: 'error', errorStatus: 502 }),
    ]
    const event = {
      id: 'act1', timestamp: iso(16), kind: 'proxy', outcome: 'success', durationMs: 5, routerId: 'support', name: 'POST /v1/files', status: 200,
      forwardedUnread: 'path_not_supported', trace: [{ panel: 'request', message: 'passthrough:forwarded-unread', details: { reason: 'path_not_supported' } }],
    }
    beforeEach(() => {
      const base = vi.mocked(readConfig).getMockImplementation()!
      vi.mocked(readConfig).mockImplementation((async (key: string) => key === 'usage' ? structuredClone(marked) : base(key as never)) as never)
      vi.mocked(readActivity).mockResolvedValue([event] as never)
    })
    afterEach(() => { vi.mocked(readActivity).mockResolvedValue([]) })

    it('travels through list_requests, list_errors, get_request and get_call', async () => {
      const listedIds = Object.fromEntries((await list('viewer')).body.records.map((r: { id: string; forwardedUnread?: string }) => [r.id, r.forwardedUnread]))
      expect(listedIds).toEqual({ u: 'token_input', x: 'token_input' })
      const errors = JSON.parse((await call('viewer', 'list_errors', DAY)).text)
      expect(errors.records[0]).toMatchObject({ id: 'x', forwardedUnread: 'token_input' })
      const one = JSON.parse((await call('viewer', 'get_request', { id: 'u' })).text)
      expect(one.record.forwardedUnread).toBe('token_input')
      expect(one.events[0].forwardedUnread).toBe('token_input')
      expect(JSON.parse((await call('viewer', 'get_call', { id: 'u' })).text).summary.response.forwardedUnread).toBe('token_input')
    })

    it('list_timeline shows the forwarded call with no usage record, and get_request opens it with its trace', async () => {
      const out = JSON.parse((await call('viewer', 'list_timeline', { ...DAY, kind: 'proxy' })).text)
      expect(out.groups[0]).toMatchObject({ id: 'act1', correlated: false, events: [{ name: 'POST /v1/files', forwardedUnread: 'path_not_supported' }] })
      expect(out.groups[0].events[0]).not.toHaveProperty('trace')
      const one = JSON.parse((await call('viewer', 'get_request', { id: 'act1' })).text)
      expect(one).toMatchObject({ record: null, hasTrace: true })
      expect(one.events[0].trace[0].message).toBe('passthrough:forwarded-unread')
      expect(JSON.parse((await call('viewer', 'list_timeline', { ...DAY, page: 9 })).text).groups).toEqual([])
    })

    it('list_timeline is denied without report:read and keeps to the routers of the owner', async () => {
      expect(await listed('blind')).not.toContain('list_timeline')
      expect((await call('blind', 'list_timeline')).text).toContain('report:read')
      expect(JSON.parse((await call('assigned', 'list_timeline', DAY)).text).groups).toEqual([])
      expect((await call('assigned', 'get_request', { id: 'act1' })).text).toContain('404')
      expect((await call('assigned', 'list_timeline', { routerId: 'support' })).isError).toBe(true)
    })
  })

  it('lists newest first with the cache fields, unknown values as null and never a 0 cost', async () => {
    const { body } = await list('viewer')
    expect(ids(body)).toEqual(['e', 'd', 'c', 'b2', 'b', 'a'])
    const byId = Object.fromEntries(body.records.map((r: { id: string }) => [r.id, r]))
    expect(byId.a).toMatchObject({ cachedInputTokens: 40, cacheCreationInputTokens: 0, ttftMs: 20, cost: 0.01, traceId: 't-a', uncachedInputTokens: 60 })
    expect(byId.b).toMatchObject({ cost: null, cachedInputTokens: null, cacheCreationInputTokens: null, ttftMs: null, outcome: 'error' })
    expect(byId.e).toMatchObject({ ttftMs: null })
    expect(byId.b).toMatchObject({ experimentId: 'e1', experimentVariantId: 'v1', experimentPick: 'sticky_kept' })
    expect(byId.a).not.toHaveProperty('experimentPick')
    expect(byId.c.traceId).toBeNull()
    expect(body.records[0]).not.toHaveProperty('trace')
  })

  it.each([
    [{ routerId: 'research' }, ['c']],
    [{ routerId: 'support', modelIds: ['openai/gpt-4o-mini'] }, ['b2', 'b']],
    [{ tokenIds: ['rt1'] }, ['b']],
    [{ experimentIds: ['e1'] }, ['b']],
    [{ experimentIds: ['nope'] }, []],
    [{ callType: 'routing' }, ['b2']],
    [{ requestType: 'embedding' }, ['c']],
    [{ outcome: 'error' }, ['b']],
    [{ sessionId: 's1' }, ['a']],
    [{ endUserId: 'u1' }, ['a']],
  ])('filters %j like the API', async (args, expected) => {
    const { body } = await list('viewer', args)
    expect(ids(body)).toEqual(expected)
  })

  it('reads an exact hour: a date-time without zone is UTC', async () => {
    const { body } = await list('viewer', { from: '2026-12-01T10:00:00', to: '2026-12-01T10:59:59' })
    expect(ids(body)).toEqual(['b2', 'b'])
    expect(ids((await list('viewer', { from: '2026-12-01T10:00:00Z', to: '2026-12-01T10:30:30+00:00' })).body)).toEqual(['b'])
  })

  it('pages without a duplicate and returns an empty page past the end', async () => {
    const seen: string[] = []
    for (const page of [1, 2, 3]) seen.push(...ids((await list('viewer', { page, pageSize: 2 })).body))
    expect(seen).toEqual(['e', 'd', 'c', 'b2', 'b', 'a'])
    const past = (await list('viewer', { page: 4, pageSize: 2 })).body
    expect(past.records).toEqual([])
    expect(past.pagination).toMatchObject({ page: 4, totalPages: 3, totalRecords: 6 })
  })

  it('never shows a router the owner is not assigned to', async () => {
    expect(ids((await list('assigned')).body)).toEqual(['c'])
    const res = await list('assigned', { routerId: 'support' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('not found or not accessible')
  })

  it('refuses a malformed or inverted window', async () => {
    expect((await list('viewer', { from: 'yesterday' })).text).toContain('from must be an ISO 8601')
    expect((await list('viewer', { from: '2026-12-02', to: '2026-12-01' })).text).toContain('from must not be after to')
  })

  it.each(['admin', 'operator', 'viewer'])('%s lists and gets a request', async (name) => {
    expect(await listed(name)).toEqual(expect.arrayContaining(['list_requests', 'get_request']))
    expect((await call(name, 'get_request', { id: 'a' })).isError).toBe(false)
  })

  it.each(['list_requests', 'get_request'])('%s is neither listed nor callable without report:read', async (tool) => {
    expect(await listed('blind')).not.toContain(tool)
    expect((await call('blind', tool, { id: 'a' })).text).toContain('report:read')
    expect(actions(`mcp:${tool}`)[0]).toMatchObject({ result: 'forbidden' })
  })

  it('get_request by record id or traceId returns the trace with the router decision and all events of the request', async () => {
    const one = JSON.parse((await call('viewer', 'get_request', { id: 'a' })).text)
    expect(one.record.trace[0]).toMatchObject({ type: 'router:scores', scores: { 'openai/gpt-4o': 0.8 } })
    expect(one).toMatchObject({ hasTrace: true, includeContent: false, contentReturned: false })
    const byTrace = JSON.parse((await call('viewer', 'get_request', { id: 't-b' })).text)
    expect(byTrace.record.id).toBe('b')
    expect(byTrace.events.map((e: { recordId?: string }) => e.recordId).sort()).toEqual(['b', 'b2'])
    expect(byTrace.record).toMatchObject({ cost: null })
    // The recap of the whole request (ROUT-992).
    expect(byTrace.timeline.summary).toMatchObject({ calls: 2, models: ['openai/gpt-4o-mini'] })
  })

  it('declares a call without trace and answers a clear error for an unknown id', async () => {
    const none = JSON.parse((await call('viewer', 'get_request', { id: 'c' })).text)
    expect(none).toMatchObject({ hasTrace: false, record: { traceId: null } })
    expect(none.note).toContain('No trace was captured')
    const missing = await call('viewer', 'get_request', { id: 'nope' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.text).toContain('404')
    expect((await call('viewer', 'get_request', { id: '..' })).isError).toBe(true)
    expect((await call('assigned', 'get_request', { id: 'a' })).text).toContain('404')
  })

  it('leaves the captured text out by default, also for an admin, and writes no audit', async () => {
    for (const args of [{ id: 'a' }, { id: 'a', includeContent: false }]) {
      const res = await call('admin', 'get_request', args)
      expect(res.text).not.toContain('SECRET PROMPT TEXT')
    }
    expect(actions('trace:content-view')).toEqual([])
  })

  it('a viewer asking for the text gets the trace without it and a reason', async () => {
    const res = await call('viewer', 'get_request', { id: 'a', includeContent: true })
    expect(res.text).not.toContain('SECRET PROMPT TEXT')
    expect(JSON.parse(res.text)).toMatchObject({ includeContent: true, contentReturned: false, contentWithheld: "this token does not hold 'trace:read'" })
    expect(actions('trace:content-view')).toEqual([])
  })

  it('an admin with includeContent sees the text and the view is audited; a token without trace:read does not', async () => {
    const res = JSON.parse((await call('admin', 'get_request', { id: 'a', includeContent: true })).text)
    expect(res.contentReturned).toBe(true)
    expect(JSON.stringify(res.record.trace)).toContain('SECRET PROMPT TEXT')
    expect(actions('trace:content-view')).toHaveLength(1)
    // The timeline events never carry the text.
    expect(JSON.stringify(res.events)).not.toContain('SECRET PROMPT TEXT')
    const scoped = await call('admin-read', 'get_request', { id: 'a', includeContent: true })
    expect(scoped.isError).toBe(true)
    expect(scoped.text).toContain('report:read')
  })
})

describe('model kind on MCP: list_models, get_model, set_model_kind (ROUT-1106)', () => {
  it('list_models and get_model answer kind; list_models filters by kind', async () => {
    const all = JSON.parse((await call('viewer', 'list_models')).text)
    expect(all.map((m: { id: string; kind: string }) => [m.id, m.kind])).toEqual([['ds-chat', 'chat'], ['ds-emb', 'embedding']])
    expect(JSON.parse((await call('viewer', 'list_models', { kind: 'embedding' })).text).map((m: { id: string }) => m.id)).toEqual(['ds-emb'])
    expect((await call('viewer', 'list_models', { kind: 'image' })).isError).toBe(true)
    expect(JSON.parse((await call('viewer', 'get_model', { id: 'ds-emb' })).text).kind).toBe('embedding')
  })

  it.each(['admin-model'])('%s sets the kind through PUT /api/models/:id: stored, pinned, audited', async (name) => {
    const res = await call(name, 'set_model_kind', { id: 'ds-chat', kind: 'decision' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ id: 'ds-chat', kind: 'decision' })
    expect(instances[0]).toMatchObject({ capabilities: { decision: true }, fieldOverrides: { capabilities: true } })
    expect(actions('model:update')[0]).toMatchObject({ result: 'success', details: expect.objectContaining({ kind: 'decision' }) })
  })

  it('a value outside chat, embedding, decision is refused with fields.kind and nothing is written', async () => {
    const res = await call('admin-model', 'set_model_kind', { id: 'ds-chat', kind: 'image' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('kind:')
    expect(writeConfig).not.toHaveBeenCalledWith('instances', expect.anything())
  })

  it.each(['viewer', 'operator-write', 'admin-read'])('%s cannot set it: not listed, call refused with model:write, nothing written', async (name) => {
    expect(await listed(name)).not.toContain('set_model_kind')
    const res = await call(name, 'set_model_kind', { id: 'ds-chat', kind: 'embedding' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('model:write')
    expect(writeConfig).not.toHaveBeenCalledWith('instances', expect.anything())
  })
})

describe('model price schedule on MCP: set_model_price_schedule, list_models, get_model (ROUT-1326)', () => {
  const night = { label: 'night', from: '22:00', to: '24:00', timezone: 'Europe/Rome', inputPerMillion: 0.1, outputPerMillion: 0.4 }
  beforeEach(() => { (instances[0] as { cost?: unknown }).cost = { inputPerMillion: 1, outputPerMillion: 2 } })

  it('sets windows through PUT /api/models/:id and answers the current price; list_models and get_model show them', async () => {
    const res = await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: [night] })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ id: 'ds-chat', pricingSchedule: [night], currentPrice: { inputPerMillion: expect.any(Number) } })
    expect(instances[0]).toMatchObject({ cost: { pricingSchedule: [night] }, fieldOverrides: { pricingSchedule: true } })
    expect(actions('model:update')[0]).toMatchObject({ result: 'success' })
    for (const read of [JSON.parse((await call('viewer', 'get_model', { id: 'ds-chat' })).text), JSON.parse((await call('viewer', 'list_models')).text)[0]]) {
      expect(read).toMatchObject({ pricingSchedule: [night], currentPrice: { inputPerMillion: expect.any(Number), nextChangeAt: expect.any(String) } })
    }
  })

  it('null removes the windows', async () => {
    await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: [night] })
    const res = await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: null })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text).pricingSchedule).toEqual([])
    expect((instances[0] as { cost: Record<string, unknown> }).cost).toEqual({ inputPerMillion: 1, outputPerMillion: 2 })
    expect(JSON.parse((await call('viewer', 'get_model', { id: 'ds-chat' })).text)).not.toHaveProperty('pricingSchedule')
  })

  it('API errors pass as they are: bad timezone, overlap; a non-array schedule is refused', async () => {
    const tz = await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: [{ ...night, timezone: 'Mars/Base' }] })
    expect(tz.isError).toBe(true)
    expect(tz.text).toContain('timezone')
    const overlap = await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: [night, { ...night, label: 'late', from: '23:00' }] })
    expect(overlap.isError).toBe(true)
    expect((await call('admin-model', 'set_model_price_schedule', { id: 'ds-chat', schedule: 'night' })).isError).toBe(true)
    expect((await call('admin-model', 'set_model_price_schedule', { id: 'nope', schedule: [night] })).isError).toBe(true)
  })

  it.each(['viewer', 'operator-write', 'admin-read'])('%s cannot set it: not listed, call refused with model:write, nothing written', async (name) => {
    expect(await listed(name)).not.toContain('set_model_price_schedule')
    const res = await call(name, 'set_model_price_schedule', { id: 'ds-chat', schedule: [night] })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('model:write')
    expect(writeConfig).not.toHaveBeenCalledWith('instances', expect.anything())
  })
})

describe('reasoning on MCP: detected and effective, set_model_thinking, detect_model_reasoning (ROUT-1324)', () => {
  const AT = '2026-12-09T00:00:00.000Z'
  beforeEach(() => {
    connections.push({ id: 'c-oll', label: 'Ollama', providerId: 'ollama', enabled: true, credentials: {}, endpoint: 'http://h:11434/v1' } as never)
    instances.push(
      { id: 'o-plain', connectionId: 'c-oll', upstreamModelId: 'llama3.2', contextWindow: 0, detectedDefaults: { thinking: false, source: 'ollama', at: AT } },
      { id: 'o-think', connectionId: 'c-oll', upstreamModelId: 'gpt-oss:20b', contextWindow: 0, capabilities: { tools: true }, detectedDefaults: { thinking: true, levels: ['low', 'medium', 'high'], source: 'ollama', at: AT } },
    )
  })
  // The probe writes through updateConfig: here it must persist, like the real one.
  beforeEach(() => {
    vi.mocked(updateConfig).mockImplementation((async (key: string, mutate: (c: unknown) => unknown) => {
      const current = key === 'instances' ? instances : key === 'connections' ? connections : []
      const next = await mutate(current)
      if (key === 'instances') instances = next as unknown[]
      return next
    }) as never)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('list_models and get_model answer detected and effective', async () => {
    const all = JSON.parse((await call('viewer', 'list_models')).text)
    expect(all.find((m: { id: string }) => m.id === 'ds-chat').effective).toMatchObject({ supported: null, origin: 'unset' })
    expect(all.find((m: { id: string }) => m.id === 'ds-chat').detected).toBeUndefined()
    const one = JSON.parse((await call('viewer', 'get_model', { id: 'o-think' })).text)
    expect(one.detected).toMatchObject({ thinking: true, levels: ['low', 'medium', 'high'] })
    expect(one.effective).toMatchObject({ supported: true, levels: ['low', 'medium', 'high'], origin: 'detected' })
  })

  it('set_model_thinking stores the default keeping the other capabilities; null clears; a pinned value is audited', async () => {
    const res = await call('admin-model', 'set_model_thinking', { id: 'o-think', thinking: true, thinkingLevel: 'high' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text).effective).toMatchObject({ default: true, defaultLevel: 'high', defaultOrigin: 'manual' })
    expect((instances[3] as { capabilities: unknown }).capabilities).toEqual({ tools: true, thinking: true, thinkingLevel: 'high' })
    await call('admin-model', 'set_model_thinking', { id: 'o-think', thinkingLevel: null })
    expect((instances[3] as { capabilities: unknown }).capabilities).toEqual({ tools: true, thinking: true })
    expect(actions('model:update')[0]).toMatchObject({ result: 'success' })
  })

  it('a not-reasoning model and a level outside the detected ones are refused with the route error, nothing written', async () => {
    const no = await call('admin-model', 'set_model_thinking', { id: 'o-plain', thinking: true })
    expect(no).toMatchObject({ isError: true })
    expect(no.text).toContain('validation_failed')
    expect((await call('admin-model', 'set_model_thinking', { id: 'o-plain', thinkingLevel: 'low' })).isError).toBe(true)
    expect((instances[2] as { capabilities?: unknown }).capabilities).toBeUndefined()
    expect((await call('admin-model', 'set_model_thinking', { id: 'o-think', thinkingLevel: 'extreme' })).isError).toBe(true)
    expect((await call('admin-model', 'set_model_thinking', { id: 'o-think' })).isError).toBe(true)
  })

  it('detect_model_reasoning stores the detection, not the capabilities; Ollama down returns the reason', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ capabilities: ['completion', 'thinking'], model_info: { 'general.architecture': 'qwen3' } }), { status: 200 })))
    const ok = JSON.parse((await call('admin-model', 'detect_model_reasoning', { id: 'o-plain' })).text)
    expect(ok).toMatchObject({ changed: true, detected: { thinking: true }, effective: { supported: true } })
    expect((instances[2] as { capabilities?: unknown }).capabilities).toBeUndefined()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')))
    const down = await call('admin-model', 'detect_model_reasoning', { id: 'o-plain' })
    expect(down.isError).toBe(true)
    expect(down.text).toContain('offline')
    expect((await call('admin-model', 'detect_model_reasoning', { id: 'ds-chat' })).isError).toBe(true)
    expect(actions('model:detect').map((a) => a.result)).toEqual(expect.arrayContaining(['success', 'error']))
  })

  it.each(['set_model_thinking', 'detect_model_reasoning'])('%s: viewer, operator-write and admin-read cannot: not listed, refused with model:write', async (tool) => {
    for (const name of ['viewer', 'operator-write', 'admin-read']) {
      expect(await listed(name)).not.toContain(tool)
      const res = await call(name, tool, { id: 'o-think', thinking: true })
      expect(res.isError).toBe(true)
      expect(res.text).toContain('model:write')
    }
    expect(await listed('admin-model')).toContain(tool)
    expect(instances.map((i) => (i as { capabilities?: unknown }).capabilities)).toEqual([undefined, { embedding: true }, undefined, { tools: true }])
  })
})

describe('list_routers routingWarnings (ROUT-1112)', () => {
  const SUB = [{ id: 'sub/m1', connectionId: 'c-sub', upstreamModelId: 'm1', contextWindow: 0 }, { id: 'sub/m2', connectionId: 'c-sub', upstreamModelId: 'm2', contextWindow: 0 }]
  const WR = [
    { id: 'wr-single', name: 'wr-single', members: [], tokens: [], models: [{ modelId: 'sub/m1' }, { modelId: 'sub/m2' }] },
    { id: 'wr-ok', name: 'wr-ok', members: [], tokens: [], models: [{ modelId: 'sub/m1' }, { modelId: 'ds-chat' }] },
    { id: 'research', name: 'research', members: [], tokens: [], models: [{ modelId: 'sub/m1' }, { modelId: 'sub/m2' }] },
    { id: 'wr-orch', name: 'wr-orch', kind: 'orchestrator', members: [], tokens: [], models: [], candidates: [] },
  ]
  beforeEach(() => {
    const base = vi.mocked(readConfig).getMockImplementation()!
    vi.mocked(readConfig).mockImplementation((async (key: string) => key === 'routers' ? WR : key === 'instances' ? [...INSTANCES, ...SUB] : base(key as never)) as never)
  })
  const warningsOf = async (name: string) => {
    const res = await call(name, 'list_routers')
    expect(res.isError).toBe(false)
    return Object.fromEntries((JSON.parse(res.text) as Array<{ id: string; routingWarnings?: unknown[] }>).map((r) => [r.id, r.routingWarnings]))
  }
  const single = (suggestedModelIds: string[]) => [{ code: 'targets_single_subscription', providerId: 'anthropic-oauth', connectionId: 'c-sub', targetModelIds: ['sub/m1', 'sub/m2'], suggestedModelIds }]

  it.each(['admin', 'operator', 'viewer'])('%s gets the same warnings as the API, with registry suggestions', async (name) => {
    const w = await warningsOf(name)
    expect(w['wr-single']).toEqual(single(['ds-chat']))
    expect(w['wr-ok']).toEqual([])
    expect(w['wr-orch']).toBeUndefined()
  })

  it('without model:read (role, or token scope) the registry gives no suggestion', async () => {
    expect((await warningsOf('routeronly'))['wr-single']).toEqual(single([]))
    expect((await warningsOf('admin-read'))['wr-single']).toEqual(single([]))
  })

  it('a user limited to one router sees only that one', async () => {
    const res = await call('assigned', 'list_routers')
    const routers = JSON.parse(res.text) as Array<{ id: string; routingWarnings: unknown[] }>
    expect(routers.map((r) => r.id)).toEqual(['research'])
    expect(routers[0]!.routingWarnings).toEqual(single(['ds-chat']))
  })

  it('the tool is neither listed nor callable without router:read', async () => {
    expect(await listed('blind')).not.toContain('list_routers')
    expect((await call('blind', 'list_routers')).isError).toBe(true)
  })
})

describe('get_connection_quota, resume_connection and the pause in list_connections (ROUT-1277)', () => {
  const SECRETS = ['enc-secret-value', 'sk-provider-secret', 'private.example']
  const pauseModel = () => resilience.record({ level: 'model', id: 'ds-chat' }, { category: 'quota', resetAt: Date.now() + 600_000, origin: 'provider', window: 'unified-7d_opus' })

  it.each(['admin', 'operator', 'viewer'])('%s reads the same values as the routes, without secrets', async (name) => {
    pauseModel()
    const quota = await call(name, 'get_connection_quota', { id: 'c-key' })
    expect(quota.isError).toBe(false)
    const body = JSON.parse(quota.text)
    // the route body (windows, weights, alertAt, pause) passes through unchanged, plus liveState
    expect(Object.keys(body).sort()).toEqual(['alertAt', 'liveState', 'pause', 'providerRead', 'weights', 'windows'])
    expect(body.alertAt).toEqual([]) // no thresholds on c-key (ROUT-1294)
    expect(body.liveState).toEqual({ available: true })
    expect(body.weights).toHaveLength(2)
    expect(body.pause).toEqual({ until: expect.any(String), scope: 'models', modelIds: ['ds-chat'], source: 'provider', window: 'unified-7d_opus' })
    expectNoSecrets(quota.text, SECRETS)
    const list = await call(name, 'list_connections')
    expect(JSON.parse(list.text).find((c: { id: string }) => c.id === 'c-key').pause).toEqual(body.pause)
    expectNoSecrets(list.text, SECRETS)
  })

  it('a prepaid balance read reaches the tool as the route answers it (ROUT-1366)', async () => {
    // the mocked config answers the same array on every read, so the connection is changed in place
    const key = ((await readConfig('connections')) as ProviderConnection[]).find(c => c.id === 'c-key')!
    const before = key.quota
    key.quota = { provider: { enabled: true } }
    recordProviderRead('c-key', [{ window: 'balance', unit: 'usd', remaining: 12 }])
    try {
      const body = JSON.parse((await call('viewer', 'get_connection_quota', { id: 'c-key' })).text)
      expect(body.windows).toContainEqual(expect.objectContaining({ window: 'balance', kind: 'balance', unit: 'usd', remaining: 12, limitDerived: true, origin: 'provider' }))
    } finally {
      if (before) key.quota = before
      else delete key.quota
      forgetProviderRead('c-key')
    }
  })

  it('an unknown connection is an error; without connections:read the call is refused', async () => {
    const res = await call('admin', 'get_connection_quota', { id: 'nope' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('404')
    expect((await call('blind', 'get_connection_quota', { id: 'c-key' })).text).toContain('connections:read')
  })

  it('admin with resilience:manage resumes: the model pause ends and modelIds comes back', async () => {
    pauseModel()
    expect(await listed('admin-resume')).toContain('resume_connection')
    const res = await call('admin-resume', 'resume_connection', { id: 'c-key' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ ok: true, modelIds: ['ds-chat'] })
    expect(resilience.isAvailable({ level: 'model', id: 'ds-chat' })).toBe(true)
    expect(actions('resilience:reset')[0]).toMatchObject({ result: 'success', details: { key: { level: 'connection', id: 'c-key' }, modelIds: ['ds-chat'] } })
    expect((await call('admin-resume', 'resume_connection', { id: 'nope' })).isError).toBe(true)
  })

  it.each(['viewer-resume', 'operator-resume', 'admin-conn', 'admin'])('%s cannot resume: refused and the pause stays', async (name) => {
    pauseModel()
    expect(await listed(name)).not.toContain('resume_connection')
    const res = await call(name, 'resume_connection', { id: 'c-key' })
    expect(res.isError).toBe(true)
    expect(resilience.isAvailable({ level: 'model', id: 'ds-chat' })).toBe(false)
  })

  it('on stdio: liveState false, pause omitted (never null), resume refused without touching the API', async () => {
    const authCtx = mcpAuthContext({ transport: 'stdio', permissions: ['connections:read', 'resilience:manage'] })
    const api = { request: vi.fn(async (_m: string, path: string) => ({ status: 200, body: path.endsWith('/quota') ? { windows: [], weights: [], pause: null } : [{ ...CONNECTIONS[1], pause: null }] })) }
    const quota = JSON.parse(((await getConnectionQuotaTool.handler({ id: 'c-key' }, authCtx, api)).content[0] as { text: string }).text)
    expect(quota).toEqual({ windows: [], weights: [], liveState: { available: false, reason: expect.stringContaining('stdio') } })
    const list = JSON.parse(((await listConnectionsTool.handler({}, authCtx, api)).content[0] as { text: string }).text)
    expect(list[0]).not.toHaveProperty('pause')
    expect(list[0].liveState.available).toBe(false)
    api.request.mockClear()
    const resume = await resumeConnectionTool.handler({ id: 'c-key' }, authCtx, api)
    expect(resume.isError).toBe(true)
    expect((resume.content[0] as { text: string }).text).toContain('not available on stdio')
    expect(api.request).not.toHaveBeenCalled()
  })

  it('with the resilience module off over HTTP the pause is unknown, not null', async () => {
    const api = { request: async () => ({ status: 200, body: { windows: [], weights: [] } }) }
    const quota = JSON.parse(((await getConnectionQuotaTool.handler({ id: 'c-key' }, mcpAuthContext(), api)).content[0] as { text: string }).text)
    expect(quota).not.toHaveProperty('pause')
    expect(quota.liveState).toEqual({ available: false, reason: expect.stringContaining('resilience module is off') })
  })
})

describe('test_model on MCP (ROUT-1019)', () => {
  const missing = { ok: false, latencyMs: 12, code: 'model_not_offered', missing: true, detail: 'model "text-embedding-x" not found' }

  it('a reader runs the probe of an embedding model through testModelConfig and gets its result', async () => {
    vi.mocked(testModelConfig).mockResolvedValue({ ok: true, latencyMs: 20, kind: 'embedding' } as never)
    const res = await call('viewer', 'test_model', { id: 'ds-emb' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toEqual({ ok: true, latencyMs: 20, kind: 'embedding' })
    expect(vi.mocked(testModelConfig).mock.calls[0]![0]).toMatchObject({ id: 'ds-emb', capabilities: { embedding: true } })
  })

  it.each(['viewer', 'admin-model'])('%s: a probe that proves the model missing is reported and nothing is stored', async (name) => {
    vi.mocked(testModelConfig).mockResolvedValue(missing as never)
    const res = await call(name, 'test_model', { id: 'ds-emb' })
    expect(JSON.parse(res.text)).toMatchObject({ ok: false, code: 'model_not_offered', missing: true })
    expect(instances[1]).not.toHaveProperty('unavailable')
    expect(writeConfig).not.toHaveBeenCalledWith('instances', expect.anything())
    expect(vi.mocked(updateConfig).mock.calls.map((c) => c[0])).not.toContain('instances')
  })

  it('a probe that throws is a failed test with a code, not a tool error', async () => {
    vi.mocked(testModelConfig).mockRejectedValue(new Error('fetch failed'))
    const res = await call('viewer', 'test_model', { id: 'ds-emb' })
    expect(res.isError).toBe(false)
    expect(JSON.parse(res.text)).toMatchObject({ ok: false, code: 'unreachable', detail: 'fetch failed' })
  })

  it('an unknown model and an empty id are tool errors, no probe is made', async () => {
    const res = await call('viewer', 'test_model', { id: 'nope/none' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Model not found')
    expect((await call('viewer', 'test_model', { id: ' ' })).isError).toBe(true)
    expect(testModelConfig).not.toHaveBeenCalled()
  })

  it('without model:read the tool is not listed and the call is refused, no probe is made', async () => {
    expect(await listed('routeronly')).not.toContain('test_model')
    const res = await call('routeronly', 'test_model', { id: 'ds-emb' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('model:read')
    expect(testModelConfig).not.toHaveBeenCalled()
  })
})

describe('provider quota read: get, refresh and set_quota_provider (ROUT-1369)', () => {
  const SECRETS = ['enc-secret-value', 'sk-provider-secret', 'private.example']
  const read = vi.fn(async () => [{ window: 'unified-7d', unit: 'percent' as const, limit: 100, used: 40 }])
  let unregister: () => void
  const stored = { declared: [{ window: 'unified-7d', unit: 'percent', used: 40, declaredAt: '2026-01-15T10:00:00Z' }], weights: { output: 5 }, alertAt: [50] }
  beforeEach(() => {
    read.mockClear()
    ;(connections[0] as Record<string, unknown>)['quota'] = structuredClone({ ...stored, provider: { enabled: true, historyHours: 48 } })
    unregister = registerQuotaReader({ supports: c => c.providerId === 'anthropic-oauth', read })
  })
  afterEach(() => {
    unregister()
    stopProviderPoller()
    clearProviderQuota()
  })

  it('refresh reads once and get_connection_quota shows the same providerRead to the viewer', async () => {
    const first = await call('admin-conn', 'refresh_connection_quota', { id: 'c-sub' })
    expect(first.isError).toBe(false)
    expect(JSON.parse(first.text)).toMatchObject({ read: true, providerRead: { state: 'ok', supported: true } })
    expect(JSON.parse((await call('admin-conn-write-only', 'refresh_connection_quota', { id: 'c-sub' })).text).read).toBe(false)
    const got = await call('viewer', 'get_connection_quota', { id: 'c-sub' })
    expect(JSON.parse(got.text).providerRead).toEqual(JSON.parse(first.text).providerRead)
    expect(read).toHaveBeenCalledTimes(1)
    expectNoSecrets(first.text + got.text, SECRETS)
  })

  it('refresh answers with the route error on a connection without the read', async () => {
    const res = await call('admin-conn', 'refresh_connection_quota', { id: 'c-key' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('quota_provider_disabled')
  })

  it('set_quota_provider changes only quota.provider; invalid values name the field', async () => {
    const set = await call('admin-conn-write-only', 'set_quota_provider', { connection: ' claude sub ', intervalSec: 120 })
    expect(set.isError).toBe(false)
    expect(JSON.parse(set.text).quotaProvider).toEqual({ enabled: true, historyHours: 48, intervalSec: 120 })
    expect((connections[0] as Record<string, any>)['quota']).toEqual({ ...stored, provider: { enabled: true, historyHours: 48, intervalSec: 120 } })
    expectNoSecrets(set.text, SECRETS)
    const bad = await call('admin-conn', 'set_quota_provider', { connection: 'c-sub', intervalSec: 10 })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('quota.provider.intervalSec')
    expect((await call('admin-conn', 'set_quota_provider', { connection: 'c-sub' })).isError).toBe(true)
  })

  it.each(['admin', 'operator', 'viewer', 'viewer-conn', 'blind'])('%s cannot refresh or set: not listed, refused, nothing read or written', async (name) => {
    for (const [tool, args] of [['refresh_connection_quota', { id: 'c-sub' }], ['set_quota_provider', { connection: 'c-sub', enabled: false }]] as const) {
      expect(await listed(name)).not.toContain(tool)
      const res = await call(name, tool, args)
      expect(res.isError).toBe(true)
      expect(res.text).toContain('connections:manage')
    }
    expect(read).not.toHaveBeenCalled()
    expect(writeConfig).not.toHaveBeenCalledWith('connections', expect.anything())
  })
})

describe('quota of a router: routerId on list_connections and get_connection_quota (ROUT-1397)', () => {
  const week = { window: 'unified-7d', unit: 'percent', used: 50, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), declaredAt: new Date().toISOString() }
  const throttled = { id: 'throttled-id', name: 'throttled', members: [], models: [{ modelId: 'ds-chat' }, { modelId: 'ds-reasoner' }], tokens: [], policies: [{ type: 'quota-throttle', enabled: true, config: { weeklyCap: 80 } }] }
  beforeEach(() => {
    const read = vi.mocked(readConfig).getMockImplementation()!
    vi.mocked(readConfig).mockImplementation((async (key: never) => key === 'routers' ? [...ROUTERS, throttled] : read(key)) as never)
    Object.assign(connections[1]!, { quota: { declared: [week] } })
  })
  const quota = async (name: string, args: object = {}) => call(name, 'get_connection_quota', { id: 'c-key', ...args })

  it.each(['admin', 'operator', 'viewer'])('%s reads the throttle the route gives, by id or name, and the filtered list', async (name) => {
    const route = await client(name).request('GET', '/api/connections/c-key/quota', { query: { routerId: 'throttled-id' } })
    for (const routerId of ['throttled-id', 'throttled']) {
      const body = JSON.parse((await quota(name, { routerId })).text)
      expect(body.windows).toEqual((route.body as { windows: unknown[] }).windows)
      expect(body.windows[0].throttle).toEqual({ cap: 80, grant: 1 })
      expect(JSON.parse((await call(name, 'list_connections', { routerId })).text).map((c: { id: string }) => c.id)).toEqual(['c-key'])
    }
  })

  it('without routerId nothing changes: every connection, no throttle', async () => {
    expect((await quota('viewer')).text).not.toContain('throttle')
    expect(JSON.parse((await call('viewer', 'list_connections')).text)).toHaveLength(2)
  })

  it.each([
    ['admin-conn', 'throttled-id', 'router:read'],
    ['assigned', 'throttled-id', 'router_not_assigned'],
    ['viewer', 'nope', 'router_not_found'],
  ])('%s asking for %s is refused (%s) by both tools', async (name, routerId, reason) => {
    for (const res of [await quota(name, { routerId }), await call(name, 'list_connections', { routerId })]) {
      expect(res.isError).toBe(true)
      expect(res.text).toContain(reason)
      expect(res.text).not.toContain('c-key')
    }
  })

  it('on stdio only the cap is left: that process holds neither the readings nor the policy memory', async () => {
    const authCtx = mcpAuthContext({ transport: 'stdio', permissions: ['connections:read', 'router:read'] })
    const windows = [{ window: 'unified-7d', throttle: { cap: 80, pacePerHour: 2, paceMark: 52, grant: 0.5 } }, { window: 'requests' }]
    const api = { request: vi.fn(async () => ({ status: 200, body: { windows, weights: [] } })) }
    const body = JSON.parse(((await getConnectionQuotaTool.handler({ id: 'c-key', routerId: 'r1' }, authCtx, api)).content[0] as { text: string }).text)
    expect(body.windows).toEqual([{ window: 'unified-7d', throttle: { cap: 80 } }, { window: 'requests' }])
    expect(api.request).toHaveBeenCalledWith('GET', '/api/connections/c-key/quota', { query: { routerId: 'r1' } })
  })
})
