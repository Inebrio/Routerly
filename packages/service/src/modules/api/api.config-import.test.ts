import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []), appendActivity: vi.fn(async () => {}) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<object>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })) }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import { apiRoutes } from './api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { hashToken } from '../tokens/tokens.js'
import { createManagementClient, injectForImport } from '../mcp/management-client.js'
import { mcpAuthContext } from '../../test-support/mcp-auth.js'
import { syncConnectionsFromCatalog } from '../catalog/sync.js'

/** ROUT-1316: the creation routes keep ids and tokens only for the configuration import. */

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
afterEach(() => vi.clearAllMocks())

const EXISTING = 'sk-rt-existing-router-token-0001'
const EXP_TOKEN = 'sk-rt-existing-experiment-0001'
const API_RAW = 'sk-rt-api-import-test-token-0001'
const MCP_RAW = 'sk-rt-mcp-import-test-token-0001'
const accessToken = (id: string, audience: 'api' | 'mcp', raw: string) =>
  ({ id, name: id, audience, tokenHash: hashToken(raw), tokenSnippet: id, createdAt: '2026-01-01T00:00:00.000Z' })

let store: Record<string, any>
async function app(): Promise<FastifyInstance> {
  store = {
    roles: [{ id: 'reader', name: 'reader', permissions: ['router:read', 'profiles:read', 'spend-groups:read', 'experiments:read', 'connections:read'] }],
    users: [
      { id: 'admin', email: 'a@x', roleId: 'admin', routerIds: [], accessTokens: [accessToken('api1', 'api', API_RAW), accessToken('mcp1', 'mcp', MCP_RAW)] },
      { id: 'reader', email: 'r@x', roleId: 'reader', routerIds: [] },
    ],
    routers: [{ id: 'r-old', name: 'old', tokens: [{ id: 'tk-old', token: EXISTING, tokenSnippet: 'sk-rt-exis', createdAt: '2026-01-01T00:00:00.000Z' }], models: [], autoRouting: true }],
    experiments: [{ id: 'e-old', name: 'old', rotation: 'sticky', variants: [], tokens: [{ id: 'etk-old', token: EXP_TOKEN, tokenSnippet: 'sk-rt-exis', createdAt: '2026-01-01T00:00:00.000Z' }], createdAt: '2026-01-01T00:00:00.000Z' }],
    connections: [{ id: 'c1', label: 'oa', providerId: 'openai', enabled: true, credentials: {} }],
    instances: [], spendGroups: [], profiles: [], models: [], settings: {},
  }
  vi.mocked(verifyToken).mockReturnValue({ sub: 'admin' } as any)
  mockReadConfig.mockImplementation(async (k: string) => store[k] ?? [])
  vi.mocked(writeConfig as any).mockImplementation(async (k: string, v: any) => { store[k] = v })
  vi.mocked(updateConfig as any).mockImplementation(updateConfigVia(mockReadConfig, vi.mocked(writeConfig as any)))
  const a = Fastify({ logger: { level: 'error' } })
  await a.register(apiRoutes)
  await a.ready()
  return a
}

const tok = (id: string, token: string, over: Record<string, unknown> = {}) => ({ id, token, ...over })
const ROUTES = [
  { name: 'router', url: '/api/routers', file: 'routers', id: 'r-imp', body: { name: 'imported', models: [] }, tokens: true },
  { name: 'profile', url: '/api/profiles', file: 'profiles', id: 'p-imp', body: { kind: 'routing', label: 'Imported', policies: [{ type: 'health', enabled: true }] } },
  { name: 'spend group', url: '/api/spend-groups', file: 'spendGroups', id: 'g-imp', body: { name: 'imported' } },
  { name: 'experiment', url: '/api/experiments', file: 'experiments', id: 'e-imp', body: { name: 'imported', variants: [] }, tokens: true },
  { name: 'instance', url: '/api/instances', file: 'instances', id: 'oa/gpt-4o:2024+mini', body: { connectionId: 'c1', upstreamModelId: 'gpt-4o', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 1000 }, free: true },
  // ROUT-1319: connection ids can be `conn-for-<model id>` (free label, slash, non-ASCII), the instance id rule.
  { name: 'connection', url: '/api/connections', file: 'connections', id: 'conn-for-oa/gpt-4o', body: { providerId: 'openai', label: 'imported', enabled: true, catalogSync: false, credentials: { apiKey: 'sk-imported' } }, free: true },
] as const

const asImport = (a: FastifyInstance, url: string, body: Record<string, unknown>, userId = 'admin') =>
  injectForImport((o) => a.inject(o), { userId, via: 'session' }, { url, body })
const find = (file: string, id: string) => (store[file] as any[]).find(e => e.id === id)

describe('configuration import keeps ids and tokens (ROUT-1316)', () => {
  for (const r of ROUTES) {
    it(`${r.name}: the import keeps the id${'tokens' in r ? ' and the tokens' : ''}`, async () => {
      const a = await app()
      const tokens = 'tokens' in r ? [tok(`${r.id}-t1`, `sk-rt-imported-${r.id}-0001`, { labels: ['ci'], scopes: ['chat'], tags: { team: 'x' }, expiresAt: '2020-01-01T00:00:00.000Z', createdAt: '2025-05-05T00:00:00.000Z', lastUsedAt: '2025-06-06T00:00:00.000Z' })] : undefined
      const res = await asImport(a, r.url, { ...r.body, id: r.id, ...(tokens ? { tokens } : {}) })
      expect(res.statusCode, res.payload).toBeLessThan(300)
      const saved = find(r.file, r.id)
      expect(saved).toBeTruthy()
      if (tokens) {
        // Value, id, metadata and an expiry in the past are kept; the snippet is recomputed, lastUsedAt never travels.
        expect(saved.tokens).toEqual([{ id: `${r.id}-t1`, token: `sk-rt-imported-${r.id}-0001`, tokenSnippet: 'sk-rt-impo', createdAt: '2025-05-05T00:00:00.000Z', expiresAt: '2020-01-01T00:00:00.000Z', labels: ['ci'], scopes: ['chat'], tags: { team: 'x' } }])
        expect(JSON.parse(res.payload).token).toBeUndefined()
      }
    })

    it(`${r.name}: id already present = 409 id_taken`, async () => {
      const a = await app()
      expect((await asImport(a, r.url, { ...r.body, id: r.id })).statusCode).toBeLessThan(300)
      const again = await asImport(a, r.url, { ...r.body, name: 'second', label: 'Second', upstreamModelId: 'gpt-4o', id: r.id })
      expect(again.statusCode).toBe(409)
      expect(JSON.parse(again.payload).error).toBe('id_taken')
      expect((store[r.file] as any[]).filter(e => e.id === r.id)).toHaveLength(1)
    })

    it(`${r.name}: an invalid id is a 400`, async () => {
      const a = await app()
      const invalid = 'free' in r ? ['', ' x', 'x ', 'a\nb', 'x'.repeat(513), 42] : ['', ' x', '../etc', 'a b', 42]
      for (const id of invalid) {
        const res = await asImport(a, r.url, { ...r.body, id })
        expect(res.statusCode, String(id)).toBe(400)
      }
    })

    if ('free' in r) it(`${r.name}: keeps an id built from a free connection label (spaces, non-ASCII, slash)`, async () => {
      const a = await app()
      const id = `${r.file === 'connections' ? 'conn-for-' : ''}TypeSafe AI – modelli decisionali/jev-latest`
      expect((await asImport(a, r.url, { ...r.body, id })).statusCode).toBeLessThan(300)
      expect(find(r.file, id)).toBeDefined()
    })

    if (r.name === 'instance') {
      // ROUT-1319: the catalog stores models with a price that is not tracked as `cost: {}`; the export carries it as is.
      it('instance: an untracked price (cost {}) is imported as it is', async () => {
        const a = await app()
        const res = await asImport(a, r.url, { ...r.body, id: r.id, cost: {} })
        expect(res.statusCode, res.payload).toBeLessThan(300)
        expect(find(r.file, r.id).cost).toEqual({})
      })
      it('instance: outside the import a price without input and output is still a 400', async () => {
        const a = await app()
        const res = await a.inject({ method: 'POST', url: r.url, headers: { authorization: 'Bearer session-jwt' }, payload: { ...r.body, cost: {} } })
        expect(res.statusCode).toBe(400)
        expect(find(r.file, r.id)).toBeUndefined()
      })
    }

    it(`${r.name}: permissions stay those of the route (403 for a role without them)`, async () => {
      const a = await app()
      const res = await asImport(a, r.url, { ...r.body, id: r.id }, 'reader')
      expect(res.statusCode).toBe(403)
      expect(find(r.file, r.id)).toBeUndefined()
    })

    for (const via of ['session', 'api token', 'mcp'] as const) {
      it(`${r.name}: without the import (${via}) an id or a token in the body are never used`, async () => {
        const a = await app()
        const body = { ...r.body, id: r.id, tokens: [tok('evil', 'sk-rt-chosen-by-the-caller-0001')], token: 'sk-rt-chosen-by-the-caller-0001' }
        let status: number
        if (via === 'mcp') {
          const client = createManagementClient((o) => a.inject(o), mcpAuthContext({ user: store['users'][0], token: store['users'][0].accessTokens[1] }), { allowWrite: true })
          status = (await client.request('POST', r.url, { body })).status
        } else {
          const res = await a.inject({ method: 'POST', url: r.url, headers: { authorization: `Bearer ${via === 'session' ? 'session-jwt' : API_RAW}` }, payload: body })
          status = res.statusCode
        }
        expect(status).toBeLessThan(300)
        expect(find(r.file, r.id)).toBeUndefined()
        const all = JSON.stringify(store['routers']) + JSON.stringify(store['experiments'])
        expect(all).not.toContain('sk-rt-chosen-by-the-caller')
      })
    }
  }

  it('router and experiment: without secrets they are created with no token', async () => {
    const a = await app()
    expect((await asImport(a, '/api/routers', { name: 'bare', models: [], id: 'r-bare' })).statusCode).toBe(201)
    expect((await asImport(a, '/api/experiments', { name: 'bare', id: 'e-bare' })).statusCode).toBe(201)
    expect(find('routers', 'r-bare').tokens).toEqual([])
    expect(find('experiments', 'e-bare').tokens).toEqual([])
  })

  it('a token already used by another router or experiment = 409 token_in_use, in both directions', async () => {
    const a = await app()
    for (const [url, body, value] of [
      ['/api/routers', { name: 'n1', models: [] }, EXISTING],
      ['/api/routers', { name: 'n2', models: [] }, EXP_TOKEN],
      ['/api/experiments', { name: 'n3' }, EXISTING],
      ['/api/experiments', { name: 'n4' }, EXP_TOKEN],
    ] as const) {
      const res = await asImport(a, url, { ...body, id: `id-${body.name}`, tokens: [tok(`t-${body.name}`, value)] })
      expect(res.statusCode, `${url} ${value}`).toBe(409)
      expect(JSON.parse(res.payload).error).toBe('token_in_use')
    }
    // A token id already held, or a value repeated within the same request.
    const sameId = await asImport(a, '/api/routers', { name: 'n5', models: [], id: 'r5', tokens: [tok('etk-old', 'sk-rt-fresh-value-000000001')] })
    expect(JSON.parse(sameId.payload).error).toBe('id_taken')
    const twice = await asImport(a, '/api/routers', { name: 'n6', models: [], id: 'r6', tokens: [tok('a1', 'sk-rt-fresh-value-000000002'), tok('a2', 'sk-rt-fresh-value-000000002')] })
    expect(JSON.parse(twice.payload).error).toBe('token_in_use')
    expect(store['routers']).toHaveLength(1)
    expect(store['experiments']).toHaveLength(1)
  })

  it('two concurrent imports of the same token, one router and one experiment: exactly one lands', async () => {
    const a = await app()
    const value = 'sk-rt-raced-token-value-000001'
    const [r1, r2] = await Promise.all([
      asImport(a, '/api/routers', { name: 'race', models: [], id: 'r-race', tokens: [tok('t-r', value)] }),
      asImport(a, '/api/experiments', { name: 'race', id: 'e-race', tokens: [tok('t-e', value)] }),
    ])
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409])
  })

  it('an internal management key or a short value is never accepted as a token', async () => {
    const a = await app()
    for (const value of ['sk-rt-int-0123456789abcdef0123', 'short', 'sk-rt-with space-0123456789']) {
      const res = await asImport(a, '/api/routers', { name: 'bad', models: [], id: 'r-bad', tokens: [tok('t', value)] })
      expect(res.statusCode, value).toBe(400)
    }
  })

  it('passthrough: the import keeps the slug; a slug in use is 409 slug_taken; without the import it is generated', async () => {
    const a = await app()
    const ok = await asImport(a, '/api/routers', { name: 'Pass Name', kind: 'passthrough', id: 'pt1', slug: 'kept-slug' })
    expect(ok.statusCode, ok.payload).toBe(201)
    expect(find('routers', 'pt1').slug).toBe('kept-slug')
    const taken = await asImport(a, '/api/routers', { name: 'Other', kind: 'passthrough', id: 'pt2', slug: 'kept-slug' })
    expect(JSON.parse(taken.payload).error).toBe('slug_taken')
    const bad = await asImport(a, '/api/routers', { name: 'Other', kind: 'passthrough', id: 'pt3', slug: 'Not A Slug' })
    expect(bad.statusCode).toBe(400)
    const outside = await a.inject({ method: 'POST', url: '/api/routers', headers: { authorization: 'Bearer s' }, payload: { name: 'Free Name', kind: 'passthrough', slug: 'chosen' } })
    expect(outside.statusCode).toBe(201)
    expect(JSON.parse(outside.payload).slug).toBe('free-name')
  })

  it('audit stays that of the route', async () => {
    const a = await app()
    await asImport(a, '/api/spend-groups', { name: 'g', id: 'g-audit' })
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'spend-group:create', result: 'success', details: { id: 'g-audit' } }))
  })
})

describe('POST /api/connections in the import (ROUT-1319)', () => {
  const H = (via: 'session' | 'api token') => ({ authorization: `Bearer ${via === 'session' ? 'session-jwt' : API_RAW}` })
  const mcp = (a: FastifyInstance) => createManagementClient((o) => a.inject(o), mcpAuthContext({ user: store['users'][0], token: store['users'][0].accessTokens[1] }), { allowWrite: true })

  it('does not start the catalog sync: the import brings its own models', async () => {
    const a = await app()
    const res = await asImport(a, '/api/connections', { id: 'c-sync', providerId: 'openai', label: 'synced', enabled: true, catalogSync: true, credentials: { apiKey: 'sk-x' } })
    expect(res.statusCode, res.payload).toBe(201)
    expect(find('connections', 'c-sync').catalogSync).toBe(true)
    expect(vi.mocked(syncConnectionsFromCatalog)).not.toHaveBeenCalled()
    expect(store['instances']).toEqual([])
  })

  it('a provider that needs a credential: created disabled without it, refused when enabled', async () => {
    const a = await app()
    const off = await asImport(a, '/api/connections', { id: 'c-off', providerId: 'minimax', label: 'mm off', enabled: false, credentials: {} })
    expect(off.statusCode, off.payload).toBe(201)
    expect(find('connections', 'c-off')).toMatchObject({ id: 'c-off', enabled: false })
    const on = await asImport(a, '/api/connections', { id: 'c-on', providerId: 'minimax', label: 'mm on', enabled: true, credentials: {} })
    expect(on.statusCode).toBe(400)
    expect(JSON.parse(on.payload).error).toBe('api_key_required')
    expect(find('connections', 'c-on')).toBeUndefined()
  })

  for (const via of ['session', 'api token', 'mcp'] as const) {
    it(`outside the import (${via}): a disabled connection still needs its credential, the sync starts as before`, async () => {
      const a = await app()
      const send = async (body: Record<string, unknown>) => via === 'mcp'
        ? (await mcp(a).request('POST', '/api/connections', { body })).status
        : (await a.inject({ method: 'POST', url: '/api/connections', headers: H(via), payload: body })).statusCode
      expect(await send({ id: 'c-x', providerId: 'minimax', label: 'mm', enabled: false, credentials: {} })).toBe(400)
      expect(await send({ id: 'c-y', providerId: 'openai', label: 'oa2', enabled: true, catalogSync: true, credentials: { apiKey: 'sk-x' } })).toBe(201)
      expect(find('connections', 'c-y')).toBeUndefined()
      expect(vi.mocked(syncConnectionsFromCatalog)).toHaveBeenCalledTimes(1)
    })
  }
})

describe('token creation routes in the import (replace of an existing router or experiment)', () => {
  for (const [url, file, owner] of [['/api/routers/r-old/tokens', 'routers', 'r-old'], ['/api/experiments/e-old/tokens', 'experiments', 'e-old']] as const) {
    it(`${url}: keeps value and id; a value in use is 409 token_in_use`, async () => {
      const a = await app()
      const res = await asImport(a, url, tok('kept-id', 'sk-rt-added-by-import-00000001', { labels: ['l'] }))
      expect(res.statusCode, res.payload).toBe(200)
      expect(find(file, owner).tokens.at(-1)).toMatchObject({ id: 'kept-id', token: 'sk-rt-added-by-import-00000001', tokenSnippet: 'sk-rt-adde', labels: ['l'] })
      for (const value of [EXISTING, EXP_TOKEN]) {
        const dup = await asImport(a, url, tok('other-id', value))
        expect(dup.statusCode).toBe(409)
        expect(JSON.parse(dup.payload).error).toBe('token_in_use')
      }
      expect((await asImport(a, url, tok('x', 'too-short'))).statusCode).toBe(400)
    })

    it(`${url}: without the import an id in the body is never used, a value is the manual token and must meet its rule (ROUT-1313)`, async () => {
      const a = await app()
      const weak = await a.inject({ method: 'POST', url, headers: { authorization: `Bearer ${API_RAW}` }, payload: { id: 'chosen-id', token: 'sk-rt-chosen-by-the-caller-0001' } })
      expect(weak.statusCode).toBe(400)
      expect(weak.json().error).toBe('token_too_short')
      const manual = 'sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oWr2'
      const res = await a.inject({ method: 'POST', url, headers: { authorization: `Bearer ${API_RAW}` }, payload: { id: 'chosen-id', token: manual } })
      expect(res.statusCode).toBeLessThan(300)
      const added = find(file, owner).tokens.at(-1)
      expect(added.id).not.toBe('chosen-id')
      expect(added.token).toBe(manual)
    })
  }
})

describe('injectForImport with a method (ROUT-1319)', () => {
  it('PUT, PATCH and DELETE reach the route as the importing user, with its permissions', async () => {
    const a = await app()
    const dispatch = (o: any) => a.inject(o)
    const put = await injectForImport(dispatch, { userId: 'admin', via: 'session' }, { method: 'PUT', url: '/api/routers/r-old', body: { timeoutMs: 1234 } })
    expect(put.statusCode, put.payload).toBe(200)
    expect(find('routers', 'r-old').timeoutMs).toBe(1234)
    const denied = await injectForImport(dispatch, { userId: 'reader', via: 'session' }, { method: 'DELETE', url: '/api/routers/r-old' })
    expect(denied.statusCode).toBe(403)
    const del = await injectForImport(dispatch, { userId: 'admin', via: 'session' }, { method: 'DELETE', url: '/api/routers/r-old' })
    expect(del.statusCode).toBeLessThan(300)
    expect(find('routers', 'r-old')).toBeUndefined()
  })

  it('the key is valid only for its method and url, once', async () => {
    const a = await app()
    // A dispatch that replays the key on another method, then twice on the right one.
    const seen: number[] = []
    await injectForImport(async (o: any) => {
      seen.push((await a.inject({ ...o, method: 'DELETE' })).statusCode)
      const first = await a.inject(o)
      seen.push(first.statusCode)
      seen.push((await a.inject(o)).statusCode)
      return first
    }, { userId: 'admin', via: 'session' }, { method: 'PUT', url: '/api/routers/r-old', body: { timeoutMs: 1 } })
    expect(seen).toEqual([401, 200, 401])
    expect(find('routers', 'r-old')).toBeDefined()
  })
})
