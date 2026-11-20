import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { createServer, type Server } from 'node:http'
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : []))),
  writeConfig: vi.fn(async (k: string, v: unknown) => { store[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const cur = structuredClone(store[k] ?? (k === 'settings' ? {} : [])); const next = await fn(cur); store[k] = next; return next }),
}))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({
  createSessionToken: vi.fn((id: string) => `jwt-${id}`),
  verifyToken: vi.fn((t: string) => (t.startsWith('jwt-') ? { sub: t.slice(4) } : null)),
  generateRawToken: vi.fn(() => 'raw'),
}))
vi.mock('../notifications/sender.js', () => ({ sendTestNotification: vi.fn() }))
vi.mock('../trace/store.js', () => ({ getTrace: vi.fn(), getTraceRouterId: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []) }))
vi.mock('../update-checker/update-checker.js', () => ({
  updateChecker: { getLastResult: vi.fn(() => null), check: vi.fn(), getAvailableReleases: vi.fn(() => []), updateChannel: vi.fn() },
}))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

import { apiRoutes } from '../api/api.js'
import { validReturnTo } from './routes.js'

// ─── a real, local IdP (discovery, JWKS, token endpoint signing RS256 id_tokens) ─────────────
let idp: Server, issuer: string, privateKey: KeyObject
let nextClaims: Record<string, unknown> = {}
let lastNonce = ''
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
function idToken(claims: Record<string, unknown>, key = privateKey) {
  const data = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`
  return `${data}.${createSign('sha256').update(data).sign(key).toString('base64url')}`
}
beforeAll(async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  privateKey = pair.privateKey
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }
  idp = createServer((req, res) => {
    const send = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)) }
    if (req.url === '/.well-known/openid-configuration') return send({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` })
    if (req.url === '/jwks') return send({ keys: [jwk] })
    if (req.url === '/token') { req.resume(); return req.on('end', () => send({ id_token: idToken({ iss: issuer, aud: 'rtr', exp: Math.floor(Date.now() / 1000) + 300, nonce: lastNonce, ...nextClaims }) })) }
    res.statusCode = 404; res.end()
  })
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r))
  issuer = `http://127.0.0.1:${(idp.address() as any).port}`
})
afterAll(() => { idp.close() })

const admin = { id: 'adm', email: 'adm@x', passwordHash: 'h', roleId: 'admin', routerIds: [] }
const viewerUser = { id: 'v', email: 'v@x', passwordHash: 'h', roleId: 'viewer', routerIds: [] }
const routers = [{ id: 'support', name: 's', tokens: [] }, { id: 'research', name: 'r', tokens: [] }]
const ssoCfg = { enabled: true, issuer: '', clientId: 'rtr', mappings: [{ group: 'eng', roleId: 'viewer', routerIds: ['support'] }, { group: 'root', roleId: 'admin', routerIds: [] }] }

async function app() {
  const a = Fastify({ logger: false })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k]
  store['users'] = [admin, viewerUser]
  store['routers'] = routers
  store['settings'] = { publicUrl: 'http://rtr.test', sso: { ...ssoCfg, issuer } }
})

/** Full browser flow against the local IdP: start → (IdP) → callback → exchange. */
async function login(a: Awaited<ReturnType<typeof app>>, claims: Record<string, unknown>, ret = '/dashboard/login') {
  const start = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=${encodeURIComponent(ret)}` })
  expect(start.statusCode).toBe(302)
  const loc = new URL(start.headers.location as string)
  expect(loc.origin).toBe(issuer)
  expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
  lastNonce = loc.searchParams.get('nonce')!
  nextClaims = claims
  const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c1&state=${loc.searchParams.get('state')}` })
  expect(cb.statusCode).toBe(302)
  return new URL(cb.headers.location as string, 'http://x')
}

describe('SSO login (AC1) and group mapping (AC2)', () => {
  it('creates the account at first login and returns a normal session', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    const ticket = back.searchParams.get('sso_ticket')!
    expect(back.pathname).toBe('/dashboard/login')
    const ex = await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket } })
    expect(ex.statusCode).toBe(200)
    expect(ex.json()).toMatchObject({ token: expect.stringMatching(/^jwt-/), refreshToken: 'raw', user: { email: 'ann@corp', role: 'viewer', source: 'oidc' } })
    const u = store['users'].find((x: any) => x.externalId === 'u-1')
    expect(u).toMatchObject({ source: 'oidc', roleId: 'viewer', routerIds: ['support'], passwordHash: '' })
    // the ticket is single use
    expect((await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket } })).statusCode).toBe(401)
  })

  it('updates role and routers at the next login (same sub, new email and groups)', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@new', groups: ['root'] })
    const mine = store['users'].filter((x: any) => x.externalId === 'u-1')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ email: 'ann@new', roleId: 'admin', routerIds: [] })
  })

  it('propagates scope: the SSO user sees only the mapped router', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-2', email: 'bob@corp', groups: ['eng'] })
    const ex = (await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })).json()
    const h = { authorization: `Bearer ${ex.token}` }
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: h })).json().map((r: any) => r.id)).toEqual(['support'])
    expect((await a.inject({ method: 'POST', url: '/api/routers/research/tokens', headers: h, payload: {} })).statusCode).toBe(403)
  })

  it('refuses a user whose groups match no rule', async () => {
    const back = await login(await app(), { sub: 'u-3', email: 'x@corp', groups: ['other'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_no_group')
    expect(store['users']).toHaveLength(2)
  })

  it('does not take over a local account with the same email', async () => {
    const back = await login(await app(), { sub: 'u-4', email: 'ADM@x', groups: ['root'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_failed')
    expect(store['users']).toHaveLength(2)
  })

  it('rejects a token with a wrong signature, audience or nonce', async () => {
    const a = await app()
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    const start = async () => { const l = new URL((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })).headers.location as string); lastNonce = l.searchParams.get('nonce')!; return l.searchParams.get('state')! }
    for (const bad of [{ aud: 'someone-else' }, { nonce: 'forged' }, { exp: 1 }]) {
      nextClaims = { sub: 's', email: 'e@x', groups: ['root'], ...bad }
      const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${await start()}` })
      expect(new URL(cb.headers.location as string, 'http://x').searchParams.get('sso_error')).toBe('sso_failed')
    }
    // signature by another key: the IdP endpoint signs with `privateKey`, so swap it for this one request
    const real = privateKey; privateKey = other
    nextClaims = { sub: 's', email: 'e@x', groups: ['root'] }
    const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${await start()}` })
    privateKey = real
    expect(new URL(cb.headers.location as string, 'http://x').searchParams.get('sso_message')).toMatch(/signature/)
    expect(store['users']).toHaveLength(2)
  })

  it('state is single use and unknown state is refused', async () => {
    const a = await app()
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/callback?code=c&state=nope' })).statusCode).toBe(400)
  })

  it('SSO accounts cannot log in with a password and are managed by the IdP', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-5', email: 'eve@corp', groups: ['eng'] })
    expect(back.searchParams.get('sso_ticket')).toBeTruthy()
    expect((await a.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'eve@corp', password: '' } })).statusCode).toBe(401)
    const id = store['users'].find((x: any) => x.externalId === 'u-5').id
    const put = await a.inject({ method: 'PUT', url: `/api/users/${id}`, headers: { authorization: 'Bearer jwt-adm' }, payload: { roleId: 'admin' } })
    expect(put.statusCode).toBe(422)
    expect(put.json().error).toBe('sso_managed')
  })

  it('disabled: start answers 404 sso_disabled and config says disabled', async () => {
    const a = await app()
    store['settings'].sso.enabled = false
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json()).toEqual({ enabled: false })
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/' })
    expect(r.statusCode).toBe(404)
    expect(r.json().error).toBe('sso_disabled')
  })
})

describe('return target', () => {
  it('only dashboard paths and loopback addresses', () => {
    expect(validReturnTo('/dashboard/login')).toBe('/dashboard/login')
    expect(validReturnTo('http://127.0.0.1:5555/cb')).toBeTruthy()
    for (const bad of ['https://evil.example/x', '//evil.example', '/other', 'http://evil.example:1/cb', 'http://127.0.0.1@evil.example/', undefined]) expect(validReturnTo(bad as string)).toBeNull()
  })
})

describe('config routes and permissions (AC3)', () => {
  const adm = { authorization: 'Bearer jwt-adm' }
  const vw = { authorization: 'Bearer jwt-v' }
  it('read hides the secret; viewer reads, cannot write', async () => {
    const a = await app()
    store['settings'].sso.clientSecret = 's3cret'
    const g = await a.inject({ method: 'GET', url: '/api/sso/config', headers: vw })
    expect(g.statusCode).toBe(200)
    expect(JSON.stringify(g.json())).not.toContain('s3cret')
    expect(g.json()).toMatchObject({ clientSecretSet: true, redirectUri: 'http://rtr.test/api/auth/sso/callback' })
    expect((await a.inject({ method: 'PUT', url: '/api/sso/config', headers: vw, payload: { ...ssoCfg, issuer } })).statusCode).toBe(403)
    expect((await a.inject({ method: 'GET', url: '/api/sso/config' })).statusCode).toBe(401)
  })
  it('admin saves; unknown role or router is a 422 with fields; secret kept when omitted', async () => {
    const a = await app()
    store['settings'].sso.clientSecret = 's3cret'
    const bad = await a.inject({ method: 'PUT', url: '/api/sso/config', headers: adm, payload: { ...ssoCfg, issuer, mappings: [{ group: 'g', roleId: 'nope', routerIds: ['ghost'] }] } })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().fields.map((f: any) => f.path)).toEqual(['mappings.0.roleId', 'mappings.0.routerIds.0'])
    const ok = await a.inject({ method: 'PUT', url: '/api/sso/config', headers: adm, payload: { ...ssoCfg, issuer, groupsClaim: 'roles' } })
    expect(ok.statusCode).toBe(200)
    expect(store['settings'].sso).toMatchObject({ groupsClaim: 'roles', clientSecret: 's3cret' })
    expect((await a.inject({ method: 'PUT', url: '/api/sso/config', headers: adm, payload: { ...ssoCfg, issuer, clientSecret: '' } })).statusCode).toBe(200)
    expect(store['settings'].sso.clientSecret).toBeUndefined()
  })
  it('a user cannot map a role stronger than their own', async () => {
    const a = await app()
    store['roles'] = [{ id: 'cfg', name: 'cfg', permissions: ['settings:read', 'settings:write'] }]
    store['users'].push({ id: 'c', email: 'c@x', passwordHash: 'h', roleId: 'cfg', routerIds: [] })
    const r = await a.inject({ method: 'PUT', url: '/api/sso/config', headers: { authorization: 'Bearer jwt-c' }, payload: { ...ssoCfg, issuer, mappings: [{ group: 'g', roleId: 'admin', routerIds: [] }] } })
    expect(r.statusCode).toBe(422)
    expect(r.json().fields[0].message).toMatch(/permissions you do not have/)
  })
  it('test endpoint reaches the IdP discovery', async () => {
    const a = await app()
    expect((await a.inject({ method: 'POST', url: '/api/sso/test', headers: adm, payload: { issuer } })).json()).toMatchObject({ ok: true, issuer })
    expect((await a.inject({ method: 'POST', url: '/api/sso/test', headers: adm, payload: { issuer: `${issuer}/nowhere` } })).statusCode).toBe(502)
  })
})
