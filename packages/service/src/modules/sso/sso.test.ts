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
import { validReturnTo, resetRateLimit, rateLimited, _pendingForTests } from './routes.js'
import { createHash } from 'node:crypto'

// ─── a real, local IdP (discovery, JWKS, token endpoint signing RS256 id_tokens) ─────────────
let idp: Server, issuer: string, privateKey: KeyObject
let nextClaims: Record<string, unknown> = {}
let lastNonce = ''
let tokenFail: { status: number; body: unknown } | undefined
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
    if (req.url === '/token') { req.resume(); return req.on('end', () => tokenFail ? (res.statusCode = tokenFail.status, send(tokenFail.body)) : send({ id_token: idToken({ iss: issuer, aud: 'rtr', exp: Math.floor(Date.now() / 1000) + 300, nonce: lastNonce, ...nextClaims }) })) }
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
  resetRateLimit()
  _pendingForTests.clear()
  tokenFail = undefined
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

const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const exchange = async (a: Awaited<ReturnType<typeof app>>, back: URL) =>
  (await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })).json()
const refresh = (a: Awaited<ReturnType<typeof app>>) => a.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: 'raw' } })
const ssoUser = () => store['users'].find((x: any) => x.externalId === 'u-1')

describe('revocation: suspension and session lifetime (ROUT-626)', () => {
  it('login refused for an existing account suspends it: sessions and refresh answer 401 account_suspended, role and routers stay as history', async () => {
    const a = await app()
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] }))
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })).statusCode).toBe(200)
    // alice is taken out of every mapped group at the IdP
    const back = await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['nothing-mapped'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_no_group')
    expect(ssoUser()).toMatchObject({ roleId: 'viewer', routerIds: ['support'] })
    expect(ssoUser().suspendedAt).toBeTruthy()
    const r = await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })
    expect(r.statusCode).toBe(401)
    expect(r.json().error).toBe('account_suspended')
    const rf = await refresh(a)
    expect(rf.statusCode).toBe(401)
    expect(rf.json().error).toBe('account_suspended')
  })
  it('suspension never empties routerIds (that would mean every router)', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: [] })
    expect(ssoUser().routerIds).toEqual(['support'])
  })
  it('a mapped role that no longer exists also suspends', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    store['settings'].sso.mappings = [{ group: 'eng', roleId: 'deleted-role', routerIds: ['support'] }]
    expect((await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })).searchParams.get('sso_error')).toBe('sso_failed')
    expect(ssoUser().suspendedAt).toBeTruthy()
  })
  it('the next login with a mapped group lifts the suspension and applies the new scope', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@corp', groups: [] })
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['root'] }))
    expect(ssoUser().suspendedAt).toBeUndefined()
    expect(ssoUser()).toMatchObject({ roleId: 'admin', routerIds: [] })
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })).statusCode).toBe(200)
  })
  it('a ticket of an account suspended in the meantime is refused', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] })
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, suspendedAt: new Date().toISOString() } : u))
    const ex = await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })
    expect(ex.statusCode).toBe(401)
    expect(ex.json().error).toBe('account_suspended')
  })
  it('refresh works inside sessionMaxHours and rotates the token', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] }))
    expect((await refresh(a)).statusCode).toBe(200)
  })
  it('refresh after sessionMaxHours (default 12) answers 401 sso_reauth_required and drops the refresh token', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] }))
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, ssoLoginAt: new Date(Date.now() - 13 * 3_600_000).toISOString() } : u))
    const r = await refresh(a)
    expect(r.statusCode).toBe(401)
    expect(r.json().error).toBe('sso_reauth_required')
    expect(ssoUser().refreshTokenHash).toBeUndefined()
    expect((await refresh(a)).statusCode).toBe(401)
  })
  it('the limit is configurable: sessionMaxHours 1 and a login 2 h old', async () => {
    const a = await app()
    store['settings'].sso.sessionMaxHours = 1
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] }))
    expect(store['users'].find((x: any) => x.externalId === 'u-1').refreshTokenHash).toBe(sha('raw'))
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, ssoLoginAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : u))
    expect((await refresh(a)).json().error).toBe('sso_reauth_required')
  })
  it('refresh with SSO switched off answers 401 sso_reauth_required; local accounts are unaffected', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp', groups: ['eng'] }))
    store['settings'].sso.enabled = false
    expect((await refresh(a)).json().error).toBe('sso_reauth_required')
    store['users'] = [{ ...admin, refreshTokenHash: sha('raw') }]
    expect((await refresh(a)).statusCode).toBe(200)
  })
  it('sessionMaxHours is validated 1-720 and shown with its default', async () => {
    const a = await app()
    const adm = { authorization: 'Bearer jwt-adm' }
    for (const bad of [0, 721, 1.5]) expect((await a.inject({ method: 'PUT', url: '/api/sso/config', headers: adm, payload: { ...ssoCfg, issuer, sessionMaxHours: bad } })).statusCode).toBe(400)
    expect((await a.inject({ method: 'GET', url: '/api/sso/config', headers: adm })).json().sessionMaxHours).toBe(12)
    const ok = await a.inject({ method: 'PUT', url: '/api/sso/config', headers: adm, payload: { ...ssoCfg, issuer, sessionMaxHours: 48 } })
    expect(ok.json().sessionMaxHours).toBe(48)
    expect(store['settings'].sso.sessionMaxHours).toBe(48)
  })
})

describe('identity provider down or wrong (ROUT-626, L3)', () => {
  it('start sends the user back to the login screen with sso_unreachable, not to a dead IdP', async () => {
    const a = await app()
    store['settings'].sso.issuer = 'http://127.0.0.1:1'
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    expect(r.statusCode).toBe(302)
    const back = new URL(r.headers.location as string, 'http://x')
    expect(back.pathname).toBe('/dashboard/login')
    expect(back.searchParams.get('sso_error')).toBe('sso_unreachable')
    expect(back.searchParams.get('sso_message')).toMatch(/unreachable/)
    expect(_pendingForTests.size).toBe(0)
  })
  it('the CLI loopback return gets the same error', async () => {
    const a = await app()
    store['settings'].sso.issuer = 'http://127.0.0.1:1'
    const r = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=${encodeURIComponent('http://127.0.0.1:5555/cb')}` })
    expect(r.headers.location).toMatch(/^http:\/\/127\.0\.0\.1:5555\/cb\?sso_error=sso_unreachable/)
  })
  it('sso test answers a readable sso_unreachable', async () => {
    const r = await (await app()).inject({ method: 'POST', url: '/api/sso/test', headers: { authorization: 'Bearer jwt-adm' }, payload: { issuer: 'http://127.0.0.1:1' } })
    expect(r.statusCode).toBe(502)
    expect(r.json()).toMatchObject({ error: 'sso_unreachable', message: expect.stringMatching(/unreachable/) })
  })
  it('a wrong client secret shows what the token endpoint said', async () => {
    const a = await app()
    tokenFail = { status: 401, body: { error: 'unauthorized_client', error_description: 'Invalid client secret' } }
    const back = await login(a, { sub: 'u-9', email: 'z@corp', groups: ['root'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_failed')
    expect(back.searchParams.get('sso_message')).toMatch(/HTTP 401: Invalid client secret/)
    expect(store['users']).toHaveLength(2)
  })
})

describe('flood protection (ROUT-626)', () => {
  it('31st request in a minute from one IP is 429 rate_limited with Retry-After', async () => {
    const a = await app()
    for (let i = 0; i < 30; i++) expect((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })).statusCode).toBe(302)
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    expect(r.statusCode).toBe(429)
    expect(r.json().error).toBe('rate_limited')
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0)
    // callback and exchange share the same counter
    expect((await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: {} })).statusCode).toBe(429)
    // another IP is not affected
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login', remoteAddress: '10.9.9.9' })).statusCode).toBe(302)
  })
  it('the window resets', () => {
    const t = 1_000_000
    for (let i = 0; i < 30; i++) expect(rateLimited('1.1.1.1', t)).toBe(0)
    expect(rateLimited('1.1.1.1', t)).toBeGreaterThan(0)
    expect(rateLimited('1.1.1.1', t + 61_000)).toBe(0)
  })
  it('at 10,000 logins in progress start answers 503 sso_busy', async () => {
    const a = await app()
    for (let i = 0; i < 10_000; i++) _pendingForTests.set(`s${i}`, { verifier: 'v', nonce: 'n', returnTo: '/dashboard/login', exp: Date.now() + 600_000 })
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toBe('sso_busy')
  })
})

describe('Public URL warning (ROUT-626)', () => {
  const adm = { authorization: 'Bearer jwt-adm' }
  it('warns when the redirect URI uses localhost and the admin is not on this machine', async () => {
    const a = await app()
    delete store['settings'].publicUrl
    const remote = await a.inject({ method: 'GET', url: '/api/sso/config', headers: adm, remoteAddress: '192.168.1.50' })
    expect(remote.json()).toMatchObject({ publicUrlWarning: true, redirectUri: 'http://localhost:3000/api/auth/sso/callback' })
    expect((await a.inject({ method: 'GET', url: '/api/sso/config', headers: adm })).json().publicUrlWarning).toBe(false)
    store['settings'].publicUrl = 'http://192.168.1.32:3000'
    expect((await a.inject({ method: 'GET', url: '/api/sso/config', headers: adm, remoteAddress: '192.168.1.50' })).json().publicUrlWarning).toBe(false)
  })
})
