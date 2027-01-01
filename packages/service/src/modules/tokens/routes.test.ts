import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (orig) => ({
  ...(await orig<typeof import('../config/loader.js')>()),
  readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn(),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn(() => 'jwt'),
  verifyToken: vi.fn(() => ({ sub: 'u1' })),
  generateRawToken: vi.fn(() => 'r'),
}))
vi.mock('../notifications/sender.js', () => ({ sendTestNotification: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn(), listOpenTraces: vi.fn(() => []) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { logAudit } from '../audit/logger.js'
import { apiRoutes } from '../api/api.js'
import { hashToken } from './tokens.js'

const mockRead = vi.mocked(readConfig as (k: string) => Promise<any>)
const mockWrite = vi.mocked(writeConfig as (k: string, v: any) => Promise<void>)
const mockUpdate = vi.mocked(updateConfig as (k: string, f: (c: any) => any) => Promise<any>)

const API_TOKEN_PREFIX = 'sk-rt-api-'
const RAW = `${API_TOKEN_PREFIX}${'a'.repeat(64)}`
const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
let users: any[]

function token(over: Record<string, unknown> = {}) {
  return { id: 't1', name: 'ci', audience: 'api', tokenHash: hashToken(RAW), tokenSnippet: RAW.slice(0, 14),
    createdAt: '2026-01-01T00:00:00.000Z', expiresAt: future(30), permissions: ['model:read'], ...over }
}

async function app() {
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` })

beforeEach(() => {
  vi.clearAllMocks()
  users = [{ id: 'u1', email: 'u@x.io', passwordHash: 'h', roleId: 'admin', routerIds: [], accessTokens: [token()] }]
  mockRead.mockImplementation(async (k: string) => (k === 'users' ? users : k === 'settings' ? {} : []) as never)
  mockWrite.mockResolvedValue(undefined)
  mockUpdate.mockImplementation(async (k, f) => { const next = await f(await mockRead(k)); if (k === 'users') users = next; return next })
})

describe('api token authentication', () => {
  it('allows an in-scope call and audits it with the token name', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/models', headers: bearer(RAW) })
    expect(res.statusCode).toBe(200)
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      action: 'access_token:use', details: { tokenId: 't1', tokenName: 'ci', audience: 'api' },
    }))
  })

  it('refuses an out-of-scope call with 403', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/users', headers: bearer(RAW) })
    expect(res.statusCode).toBe(403)
  })

  it('GET /api/routers needs router:read in the token scope (403 otherwise)', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/routers', headers: bearer(RAW) })
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toBe('Required permission: router:read')
    users[0].accessTokens = [token({ permissions: ['router:read'] })]
    expect((await (await app()).inject({ method: 'GET', url: '/api/routers', headers: bearer(RAW) })).statusCode).toBe(200)
  })

  it('an admin token without settings:write cannot trigger a system update', async () => {
    const res = await (await app()).inject({ method: 'POST', url: '/api/system/update', headers: bearer(RAW) })
    expect(res.statusCode).toBe(403)
    expect(res.json().message).toBe('Required permission: settings:write')
  })

  it('401 for unknown, revoked and expired tokens', async () => {
    const a = await app()
    expect((await a.inject({ method: 'GET', url: '/api/models', headers: bearer(`${API_TOKEN_PREFIX}zzz`) })).statusCode).toBe(401)
    users[0].accessTokens = [token({ expiresAt: new Date(Date.now() - 1000).toISOString() })]
    expect((await a.inject({ method: 'GET', url: '/api/models', headers: bearer(RAW) })).statusCode).toBe(401)
    users[0].accessTokens = []
    expect((await a.inject({ method: 'GET', url: '/api/models', headers: bearer(RAW) })).statusCode).toBe(401)
  })

  it('scope is capped by the owner\'s current role', async () => {
    users[0].roleId = 'viewer'
    users[0].accessTokens = [token({ permissions: ['model:read', 'model:write'] })]
    const res = await (await app()).inject({ method: 'POST', url: '/api/models', headers: bearer(RAW), payload: {} })
    expect(res.statusCode).toBe(403)
  })

  it('cannot manage tokens or credentials, but may read /api/me with its expiry', async () => {
    const a = await app()
    users[0].accessTokens = [token({ permissions: ['model:read'] })]
    const mint = await a.inject({ method: 'POST', url: '/api/me/access-tokens', headers: bearer(RAW), payload: {} })
    expect(mint.statusCode).toBe(403)
    expect(mint.json().error).toBe('token_forbidden_for_api_token')
    expect((await a.inject({ method: 'PUT', url: '/api/me', headers: bearer(RAW), payload: {} })).statusCode).toBe(403)
    expect((await a.inject({ method: 'POST', url: '/api/auth/2fa/setup', headers: bearer(RAW) })).statusCode).toBe(403)
    const me = await a.inject({ method: 'GET', url: '/api/me', headers: bearer(RAW) })
    expect(me.statusCode).toBe(200)
    expect(me.json().tokenExpiresAt).toBe(users[0].accessTokens[0].expiresAt)
  })
})

describe('api token routes (session auth)', () => {
  const session = bearer('session-jwt')

  const body = (over: Record<string, unknown> = {}) => ({ name: 'ci', audience: 'api', expiresAt: future(30), permissions: ['model:read'], ...over })

  it('creates an api token: value once, only the hash stored, audit has no secret', async () => {
    users[0].accessTokens = []
    const res = await (await app()).inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: body() })
    expect(res.statusCode).toBe(201)
    const out = res.json()
    expect(out.token).toMatch(/^sk-rt-api-[0-9a-f]{64}$/)
    expect(out.tokenHash).toBeUndefined()
    const stored = users[0].accessTokens[0]
    expect(stored.tokenHash).toBe(hashToken(out.token))
    expect(JSON.stringify(users)).not.toContain(out.token)
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain(out.token)
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'access_token:create' }))
  })

  it('creates an mcp token with optional expiry and no scope', async () => {
    users[0].accessTokens = []
    const res = await (await app()).inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: { name: 'laptop', audience: 'mcp' } })
    expect(res.statusCode).toBe(201)
    expect(res.json().token).toMatch(/^sk-rt-mcp-/)
    expect(users[0].accessTokens[0].permissions).toBeUndefined()
  })

  it.each([
    ['past expiry', { expiresAt: new Date(Date.now() - 1000).toISOString() }, 422, 'token_expiry_past'],
    ['expiry beyond 365 days', { expiresAt: future(400) }, 422, 'token_expiry_too_far'],
    ['missing expiry on api', { expiresAt: undefined }, 422, 'token_expiry_required'],
    ['empty scope', { permissions: [] }, 400, 'validation_error'],
    ['unknown permission', { permissions: ['nope'] }, 400, 'validation_error'],
    ['missing scope on api', { permissions: undefined }, 400, 'validation_error'],
  ])('rejects %s with the error contract', async (_n, over, status, code) => {
    const res = await (await app()).inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: body(over) })
    expect(res.statusCode).toBe(status)
    expect(res.json().error).toBe(code)
    expect(res.json().message).toBeTypeOf('string')
  })

  it('gives the values of the sentence as params, and `reason` for a variant', async () => {
    const a = await app()
    const post = async (over: Record<string, unknown>) => (await a.inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: body(over) })).json()
    expect(await post({ expiresAt: future(400) })).toMatchObject({ error: 'token_expiry_too_far', params: { days: 365 } })
    expect(await post({ name: 'CI' })).toMatchObject({ error: 'token_name_taken', params: { name: 'CI' }, message: 'A token named "CI" already exists' })
    expect(await post({ expiresAt: new Date(Date.now() - 1000).toISOString() })).toMatchObject({ error: 'token_expiry_past', params: {} })
    expect(await post({ permissions: undefined })).toEqual({ error: 'validation_error', reason: 'token_scope_required', message: 'An API token needs a permission scope', params: {}, fields: [{ path: 'permissions', message: 'required' }] })
  })

  it('refuses a scope the creator does not hold (403) and a duplicate name (409)', async () => {
    users[0].roleId = 'viewer'
    const a = await app()
    const denied = await a.inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: body({ name: 'x', permissions: ['user:write'] }) })
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error).toBe('token_scope_exceeds_owner')
    expect(denied.json().params).toEqual({ permissions: 'user:write' })
    expect(denied.json().fields).toEqual([{ path: 'permissions', message: 'user:write' }])
    const dup = await a.inject({ method: 'POST', url: '/api/me/access-tokens', headers: session, payload: body({ name: 'CI' }) })
    expect(dup.statusCode).toBe(409)
    expect(dup.json().error).toBe('token_name_taken')
  })

  it('lists without hash, revokes (204) then 404', async () => {
    const a = await app()
    const list = await a.inject({ method: 'GET', url: '/api/me/access-tokens', headers: session })
    expect(list.json()).toHaveLength(1)
    expect(list.json()[0].tokenHash).toBeUndefined()
    expect((await a.inject({ method: 'DELETE', url: '/api/me/access-tokens/t1', headers: session })).statusCode).toBe(204)
    const gone = await a.inject({ method: 'DELETE', url: '/api/me/access-tokens/t1', headers: session })
    expect(gone.statusCode).toBe(404)
    expect(gone.json().error).toBe('token_not_found')
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({ action: 'access_token:revoke' }))
  })

  it('deprecated /api/me/mcp-tokens aliases only see and create mcp tokens', async () => {
    users[0].accessTokens.push({ ...token({ id: 'm1', name: 'dev', audience: 'mcp', permissions: undefined, expiresAt: undefined }) })
    const a = await app()
    const list = await a.inject({ method: 'GET', url: '/api/me/mcp-tokens', headers: session })
    expect(list.json().map((t: any) => t.id)).toEqual(['m1'])
    const created = await a.inject({ method: 'POST', url: '/api/me/mcp-tokens', headers: session, payload: { name: 'new' } })
    expect(created.statusCode).toBe(201)
    expect(created.json().audience).toBe('mcp')
    expect((await a.inject({ method: 'DELETE', url: '/api/me/mcp-tokens/t1', headers: session })).statusCode).toBe(404)
  })

  it('rejects a past expiry for mcp tokens too (new route and deprecated alias)', async () => {
    const a = await app()
    const expiresAt = '2020-01-01T00:00:00.000Z'
    for (const [url, payload] of [['/api/me/mcp-tokens', { name: 'p1', expiresAt }], ['/api/me/access-tokens', { name: 'p2', audience: 'mcp', expiresAt }]] as const) {
      const res = await a.inject({ method: 'POST', url, headers: session, payload })
      expect(res.statusCode).toBe(422)
      expect(res.json().error).toBe('token_expiry_past')
    }
  })

  it('GET /api/users never leaks accessTokens', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/users', headers: session })
    expect(JSON.stringify(res.json())).not.toContain(hashToken(RAW))
  })
})
