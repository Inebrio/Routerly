import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('abort') } },
  effectivePort: () => 3000,
}))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'test-jwt'),
  verifyToken: vi.fn((t: string) => ({ sub: t })),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('../../lib/crypto-cred.js', async (original) => ({ ...(await original<object>()), encryptCredential: () => 'enc' }))

import { apiRoutes } from './api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { hashToken } from '../tokens/tokens.js'

const RAW = `sk-rt-api-${'a'.repeat(64)}`
const DAY = 86_400_000
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString()
const END = at(1)

let store: Record<string, any>

beforeEach(() => {
  vi.clearAllMocks()
  store = {
    users: [{
      id: 'ann', email: 'a@x', roleId: 'admin', routerIds: [], passwordHash: 'h',
      accessTokens: [{ id: 't1', name: 'ci', audience: 'api', tokenHash: hashToken(RAW), tokenSnippet: 'sk', createdAt: at(0), expiresAt: END }],
    }],
    routers: [{ id: 'support', name: 'support', tokens: [], models: [] }],
    experiments: [{ id: 'e1', name: 'e1', rotation: 'sticky', variants: [{ id: 'v1', routerId: 'support' }], tokens: [], createdAt: at(0) }],
    mcpGateways: [{ id: 'gw', label: 'gw', enabled: true, access: 'secrets', exposes: {}, servers: [], secrets: [] }],
    settings: {},
  }
  vi.mocked(readConfig as (key: string) => Promise<any>).mockImplementation(async (key) => store[key] ?? [])
  vi.mocked(writeConfig as any).mockImplementation(async (key: string, value: unknown) => { store[key] = value })
  vi.mocked(updateConfig as any).mockImplementation(updateConfigVia(readConfig as any, writeConfig as any))
  vi.mocked(verifyToken).mockImplementation((t: string) => ({ sub: t }) as any)
})

async function call(method: 'POST' | 'PUT' | 'PATCH', url: string, bearer: string, payload: object = {}) {
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  const res = await a.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, payload })
  await a.close()
  return res
}

// Each route that hands out a new credential, with where the credential is stored.
const issuers: [string, object, () => { expiresAt?: string }][] = [
  ['/api/routers', { name: 'new one', models: [] }, () => store.routers.at(-1).tokens[0]],
  ['/api/routers/support/tokens', {}, () => store.routers[0].tokens[0]],
  ['/api/routers/support/tokens', { expiresAt: at(30) }, () => store.routers[0].tokens[0]],
  ['/api/routers/support/clone', {}, () => store.routers.at(-1).tokens[0]],
  ['/api/experiments', { name: 'e2', variants: [{ routerId: 'support' }] }, () => store.experiments.at(-1).tokens[0]],
  ['/api/experiments/e1/tokens', {}, () => store.experiments[0].tokens[0]],
  ['/api/experiments/e1/clone', {}, () => store.experiments.at(-1).tokens[0]],
  ['/api/mcp-gateways/gw/secrets', { name: 's' }, () => store.mcpGateways[0].secrets[0]],
  ['/api/mcp-gateways/gw/secrets', { name: 's', expiresAt: at(30) }, () => store.mcpGateways[0].secrets[0]],
]

describe('a credential issued with an API token ends no later than the token', () => {
  it.each(issuers)('POST %s %j', async (url, payload, issued) => {
    const res = await call('POST', url, RAW, payload)
    expect(res.statusCode, res.body).toBeLessThan(300)
    expect(issued().expiresAt).toBe(END)
  })

  it.each(issuers)('POST %s %j from a session keeps what was asked', async (url, payload, issued) => {
    const res = await call('POST', url, 'ann', payload)
    expect(res.statusCode, res.body).toBeLessThan(300)
    expect(issued().expiresAt).toBe((payload as { expiresAt?: string }).expiresAt)
  })

  it('an earlier end is kept', async () => {
    const soon = at(0.5)
    await call('POST', '/api/routers/support/tokens', RAW, { expiresAt: soon })
    expect(store.routers[0].tokens[0].expiresAt).toBe(soon)
  })

  const secret = (expiresAt?: string) => ({ id: 's1', name: 's', secretHash: 'h', snippet: 'x', createdAt: at(0), ...(expiresAt ? { expiresAt } : {}) })
  const later = at(10)
  const tenDaysOrMore = at(30)

  it.each([
    ['cannot remove the end of a secret', later, null, later],
    ['cannot push the end of a secret further', later, tenDaysOrMore, later],
    ['extends a secret only up to its own end', at(0.5), tenDaysOrMore, END],
    ['may shorten a secret', later, END, END],
    ['leaves a secret without an end as it is', undefined, null, undefined],
  ])('a token %s', async (_what, current, requested, expected) => {
    store.mcpGateways[0].secrets = [secret(current)]
    const res = await call('PUT', '/api/mcp-gateways/gw/secrets/s1', RAW, { expiresAt: requested })
    expect(res.statusCode, res.body).toBe(200)
    expect(store.mcpGateways[0].secrets[0].expiresAt).toBe(expected)
  })

  it('a session may remove the end of a secret', async () => {
    store.mcpGateways[0].secrets = [secret(later)]
    await call('PUT', '/api/mcp-gateways/gw/secrets/s1', 'ann', { expiresAt: null })
    expect(store.mcpGateways[0].secrets[0].expiresAt).toBeUndefined()
  })
})

describe('sign-in systems are set up from a session', () => {
  const body = { id: 'corp', label: 'Corp', type: 'oidc', clientId: 'c', clientSecret: 's', params: { issuer: 'https://id.example.com' } }

  it.each([['POST', '/api/sso/providers'], ['PATCH', '/api/sso/providers/corp']] as const)('%s %s is 403 with a token', async (method, url) => {
    store.ssoProviders = [{ ...body, enabled: false, mappings: [] }]
    const res = await call(method, url, RAW, method === 'POST' ? { ...body, id: 'other' } : { label: 'x' })
    expect([res.statusCode, res.json().error]).toEqual([403, 'token_forbidden_for_api_token'])
    expect(store.ssoProviders).toHaveLength(1)
    expect(store.ssoProviders[0].label).toBe('Corp')
  })

  it('a session is not affected', async () => {
    const res = await call('POST', '/api/sso/providers', 'ann', body)
    expect(res.statusCode, res.body).toBe(201)
  })
})

const scopeToken = (...permissions: string[]) => { store.users[0].accessTokens[0].permissions = permissions }
const gateway = (patch: object) => Object.assign(store.mcpGateways[0], patch)

describe('a gateway secret needs the permission to use the gateway', () => {
  const stored = { id: 's1', name: 's', secretHash: 'h', snippet: 'x', createdAt: at(0), scope: { up: ['read'] } }

  it('cannot be created with a token that only manages gateways', async () => {
    scopeToken('mcpgw:manage', 'mcpgw:read')
    const res = await call('POST', '/api/mcp-gateways/gw/secrets', RAW, { name: 's' })
    expect([res.statusCode, res.json().message]).toEqual([403, 'Required permission: mcpgw:use'])
    expect(store.mcpGateways[0].secrets).toEqual([])
  })

  it('cannot be changed with a token that only manages gateways', async () => {
    scopeToken('mcpgw:manage', 'mcpgw:read')
    gateway({ secrets: [stored] })
    const res = await call('PUT', '/api/mcp-gateways/gw/secrets/s1', RAW, { scope: null })
    expect(res.statusCode, res.body).toBe(403)
    expect(store.mcpGateways[0].secrets).toEqual([stored])
  })

  it('is created and changed with a token that also uses gateways', async () => {
    scopeToken('mcpgw:manage', 'mcpgw:use')
    const created = await call('POST', '/api/mcp-gateways/gw/secrets', RAW, { name: 's' })
    expect([created.statusCode, created.json().secret.expiresAt]).toEqual([201, END])
    const changed = await call('PUT', `/api/mcp-gateways/gw/secrets/${created.json().secret.id}`, RAW, { name: 'n' })
    expect(changed.statusCode, changed.body).toBe(200)
  })

  it('is not asked of a session', async () => {
    store.roles = [{ id: 'keeper', name: 'keeper', permissions: ['mcpgw:manage'] }]
    store.users[0].roleId = 'keeper'
    const res = await call('POST', '/api/mcp-gateways/gw/secrets', 'ann', { name: 's' })
    expect(res.statusCode, res.body).toBe(201)
  })
})

describe('access without a credential is opened from a session', () => {
  const tool = { enabled: true, scope: 'read' }
  beforeEach(() => {
    store.mcpServers = [{ id: 'up', label: 'up', enabled: true, url: 'https://up.example.com', tools: { a: tool, b: tool } }]
    gateway({ servers: ['up'], exposes: { up: ['a'] } })
  })
  const open = { access: 'open', confirmOpen: true }
  const put = (bearer: string, payload: object) => call('PUT', '/api/mcp-gateways/gw', bearer, payload)

  it.each([
    ['switch a gateway to open', {}, open],
    ['offer one more tool on an open gateway', { access: 'open' }, { exposes: { up: ['a', 'b'] } }],
    ['turn an open gateway back on', { access: 'open', enabled: false }, { enabled: true }],
  ])('a token cannot %s', async (_what, current, patch) => {
    gateway(current)
    const before = structuredClone(store.mcpGateways[0])
    const res = await put(RAW, patch)
    expect([res.statusCode, res.json().error]).toEqual([403, 'token_forbidden_for_api_token'])
    expect(store.mcpGateways[0]).toEqual(before)
  })

  it('a token cannot create an open gateway', async () => {
    const res = await call('POST', '/api/mcp-gateways', RAW, { id: 'other', label: 'o', ...open })
    expect(res.statusCode, res.body).toBe(403)
    expect(store.mcpGateways).toHaveLength(1)
  })

  it.each([
    ['rename', { label: 'n' }],
    ['offer fewer tools on', { exposes: { up: [] } }],
    ['disable', { enabled: false }],
    ['close', { access: 'secrets' }],
  ])('a token may %s an open gateway', async (_what, patch) => {
    gateway({ access: 'open' })
    const res = await put(RAW, patch)
    expect(res.statusCode, res.body).toBe(200)
  })

  it('a session opens a gateway', async () => {
    const res = await put('ann', open)
    expect(res.statusCode, res.body).toBe(200)
  })

  const prometheus = { id: 'p', type: 'prometheus', enabled: true, authToken: 'old' }
  const protectedMetrics = () => { store.settings = { metricsEnabled: true, prometheusAuthToken: 'old', integrations: [{ ...prometheus }] } }
  const offMetrics = () => { store.settings = { metricsEnabled: false, integrations: [] } }

  it.each([
    ['set the /metrics bearer', protectedMetrics, 'PUT', '/api/settings', { prometheusAuthToken: 'mine' }],
    ['remove the /metrics bearer', protectedMetrics, 'PUT', '/api/settings', { prometheusAuthToken: '' }],
    ['turn /metrics on without a bearer', offMetrics, 'PUT', '/api/settings', { metricsEnabled: true }],
    ['add an integration with a bearer', offMetrics, 'POST', '/api/integrations', { type: 'prometheus', authToken: 'mine' }],
    ['add an integration without a bearer', offMetrics, 'POST', '/api/integrations', { type: 'prometheus' }],
    ['change the bearer of an integration', protectedMetrics, 'PATCH', '/api/integrations/p', { authToken: 'mine' }],
    ['remove the bearer of an integration', protectedMetrics, 'PATCH', '/api/integrations/p', { authToken: null }],
  ] as const)('a token cannot %s', async (_what, prepare, method, url, payload) => {
    prepare()
    const before = structuredClone(store.settings)
    const res = await call(method, url, RAW, payload)
    expect([res.statusCode, res.json().error], res.body).toEqual([403, 'token_forbidden_for_api_token'])
    expect(store.settings).toEqual(before)
  })

  it.each([
    ['send back the masked bearer', 'PUT', '/api/settings', { prometheusAuthToken: '********' }],
    ['turn /metrics off', 'PUT', '/api/settings', { metricsEnabled: false }],
    ['switch the integration off', 'PATCH', '/api/integrations/p', { enabled: false }],
  ] as const)('a token may %s', async (_what, method, url, payload) => {
    protectedMetrics()
    const res = await call(method, url, RAW, payload)
    expect(res.statusCode, res.body).toBe(200)
  })

  it('a session sets the /metrics bearer', async () => {
    protectedMetrics()
    const res = await call('PUT', '/api/settings', 'ann', { prometheusAuthToken: 'mine' })
    expect(res.statusCode, res.body).toBe(200)
    expect(store.settings.integrations[0].authToken).toBe('mine')
  })
})
