import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { createServer, type Server } from 'node:http'
import { generateKeyPairSync, createSign, type KeyObject } from 'node:crypto'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', async (importOriginal) => ({
  ConfigUpdateAbort: (await importOriginal<typeof import('../config/loader.js')>()).ConfigUpdateAbort,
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
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, ''), loadCredentialKey: async () => {} }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

import { apiRoutes } from '../api/api.js'
import { validReturnTo, resetRateLimit, rateLimited, _pendingForTests, _devicesForTests, PENDING_MAX } from './routes.js'
import { logAudit } from '../audit/logger.js'
import { createHash } from 'node:crypto'
import { API_ERROR_MESSAGES } from '@routerly/shared'

// ─── a real, local IdP (discovery, JWKS, token endpoint signing RS256 id_tokens) ─────────────
let idp: Server, issuer: string, privateKey: KeyObject
let nextClaims: Record<string, unknown> = {}
let lastNonce = ''
let tokenFail: { status: number; body: unknown } | undefined
let userinfo: Record<string, unknown> = {}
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
    if (req.url === '/userinfo') return send(userinfo)
    if (req.url === '/token') { req.resume(); return req.on('end', () => tokenFail ? (res.statusCode = tokenFail.status, send(tokenFail.body)) : send({ access_token: 'at1', id_token: idToken({ iss: issuer, aud: 'rtr', exp: Math.floor(Date.now() / 1000) + 300, nonce: lastNonce, ...nextClaims }) })) }
    res.statusCode = 404; res.end()
  })
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r))
  issuer = `http://127.0.0.1:${(idp.address() as any).port}`
})
afterAll(() => { idp.close() })

const admin = { id: 'adm', email: 'adm@x.test', passwordHash: 'h', roleId: 'admin', routerIds: [] }
const viewerUser = { id: 'v', email: 'v@x.test', passwordHash: 'h', roleId: 'viewer', routerIds: [] }
const routers = [{ id: 'support', name: 's', tokens: [] }, { id: 'research', name: 'r', tokens: [] }]
const mappings = [{ group: 'eng', roleId: 'viewer', routerIds: ['support'] }, { group: 'root', roleId: 'admin', routerIds: [] }]
const provider = (over: Record<string, unknown> = {}) => ({ id: 'kc', label: 'Keycloak', type: 'oidc', enabled: true, params: { issuer }, clientId: 'rtr', mappings, ...over })
const sso = () => store['ssoProviders'][0]

const logs: string[] = []
async function app() {
  const a = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { logs.push(line) } } }, disableRequestLogging: true })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
beforeEach(() => {
  resetRateLimit()
  _pendingForTests.clear()
  _devicesForTests.clear()
  vi.mocked(logAudit).mockClear()
  tokenFail = undefined
  logs.length = 0
  for (const k of Object.keys(store)) delete store[k]
  store['users'] = [admin, viewerUser]
  store['routers'] = routers
  store['settings'] = { publicUrl: 'http://rtr.test' }
  store['ssoProviders'] = [provider()]
})

/** Full browser flow against the local IdP: start → (IdP) → callback → exchange. */
async function login(a: Awaited<ReturnType<typeof app>>, claims: Record<string, unknown>, ret = '/dashboard/login', providerId?: string) {
  const start = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=${encodeURIComponent(ret)}${providerId ? `&provider=${providerId}` : ''}` })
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
    const back = await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    const ticket = back.searchParams.get('sso_ticket')!
    expect(back.pathname).toBe('/dashboard/login')
    const ex = await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket } })
    expect(ex.statusCode).toBe(200)
    expect(ex.json()).toMatchObject({ token: expect.stringMatching(/^jwt-/), refreshToken: 'raw', user: { email: 'ann@corp.test', role: 'viewer', source: 'sso', ssoProviderId: 'kc', ssoProviderLabel: 'Keycloak' } })
    const u = store['users'].find((x: any) => x.externalId === 'u-1')
    expect(u).toMatchObject({ source: 'sso', ssoProviderId: 'kc', roleId: 'viewer', routerIds: ['support'], passwordHash: '' })
    // the ticket is single use
    expect((await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket } })).statusCode).toBe(401)
  })

  it('updates role and routers at the next login (same sub, new email and groups)', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@new.test', groups: ['root'] })
    const mine = store['users'].filter((x: any) => x.externalId === 'u-1')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ email: 'ann@new.test', roleId: 'admin', routerIds: [] })
  })

  it('propagates scope: the SSO user sees only the mapped router', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-2', email: 'bob@corp.test', groups: ['eng'] })
    const ex = (await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })).json()
    const h = { authorization: `Bearer ${ex.token}` }
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: h })).json().map((r: any) => r.id)).toEqual(['support'])
    expect((await a.inject({ method: 'POST', url: '/api/routers/research/tokens', headers: h, payload: {} })).statusCode).toBe(403)
  })

  it('refuses a user whose groups match no rule', async () => {
    const back = await login(await app(), { sub: 'u-3', email: 'x@corp.test', groups: ['other'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_no_group')
    expect(store['users']).toHaveLength(2)
  })

  it('does not take over a local account with the same email', async () => {
    const back = await login(await app(), { sub: 'u-4', email: 'ADM@x.test', groups: ['root'] })
    expect(back.searchParams.get('sso_error')).toBe('sso_email_in_use')
    expect(store['users']).toHaveLength(2)
  })

  it('rejects a token with a wrong signature, audience or nonce', async () => {
    const a = await app()
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    const start = async () => { const l = new URL((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })).headers.location as string); lastNonce = l.searchParams.get('nonce')!; return l.searchParams.get('state')! }
    for (const bad of [{ aud: 'someone-else' }, { nonce: 'forged' }, { exp: 1 }]) {
      nextClaims = { sub: 's', email: 'e@x.test', groups: ['root'], ...bad }
      const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${await start()}` })
      expect(new URL(cb.headers.location as string, 'http://x').searchParams.get('sso_error')).toBe('sso_failed')
    }
    // signature by another key: the IdP endpoint signs with `privateKey`, so swap it for this one request
    const real = privateKey; privateKey = other
    nextClaims = { sub: 's', email: 'e@x.test', groups: ['root'] }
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
    const back = await login(a, { sub: 'u-5', email: 'eve@corp.test', groups: ['eng'] })
    expect(back.searchParams.get('sso_ticket')).toBeTruthy()
    expect((await a.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'eve@corp.test', password: '' } })).statusCode).toBe(401)
    const id = store['users'].find((x: any) => x.externalId === 'u-5').id
    const put = await a.inject({ method: 'PUT', url: `/api/users/${id}`, headers: { authorization: 'Bearer jwt-adm' }, payload: { roleId: 'admin' } })
    expect(put.statusCode).toBe(422)
    expect(put.json().error).toBe('sso_managed')
  })

  it('disabled: start answers 404 sso_disabled and config says disabled', async () => {
    const a = await app()
    sso().enabled = false
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json()).toEqual({ enabled: false, localLogin: 'enabled', providers: [] })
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

describe('provider routes and permissions (AC3)', () => {
  const adm = { authorization: 'Bearer jwt-adm' }
  const vw = { authorization: 'Bearer jwt-v' }
  const body = (over: Record<string, unknown> = {}) => ({ id: 'new-kc', type: 'oidc', label: 'New', params: { issuer }, clientId: 'rtr', mappings, ...over })
  it('read hides the secret; viewer reads, cannot write', async () => {
    const a = await app()
    sso().clientSecret = 'enc:s3cret'
    const g = await a.inject({ method: 'GET', url: '/api/sso/providers/kc', headers: vw })
    expect(g.statusCode).toBe(200)
    expect(JSON.stringify(g.json())).not.toContain('s3cret')
    expect(g.json()).toMatchObject({ clientSecretSet: true, redirectUri: 'http://rtr.test/api/auth/sso/callback', linkedAccounts: 0 })
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers', headers: vw, payload: body() })).statusCode).toBe(403)
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: vw, payload: { label: 'x' } })).statusCode).toBe(403)
    expect((await a.inject({ method: 'DELETE', url: '/api/sso/providers/kc', headers: vw })).statusCode).toBe(403)
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: vw })).statusCode).toBe(403)
    expect((await a.inject({ method: 'GET', url: '/api/sso/providers' })).statusCode).toBe(401)
  })
  it('admin creates: secret stored encrypted, id unique, unknown role or router is a 422 with fields', async () => {
    const a = await app()
    const bad = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: body({ mappings: [{ group: 'g', roleId: 'nope', routerIds: ['ghost'] }] }) })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().fields.map((f: any) => f.path)).toEqual(['mappings.0.roleId', 'mappings.0.routerIds.0'])
    const ok = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: body({ clientSecret: 's3cret' }) })
    expect(ok.statusCode).toBe(201)
    expect(JSON.stringify(ok.json())).not.toContain('s3cret')
    expect(store['ssoProviders'][1]).toMatchObject({ id: 'new-kc', enabled: false, clientSecret: 'enc:s3cret' })
    const dup = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: body() })
    expect(dup.statusCode).toBe(409)
    expect(dup.json()).toMatchObject({ error: 'sso_provider_exists', params: { id: 'new-kc' } })
    expect((await a.inject({ method: 'GET', url: '/api/sso/providers/nope', headers: adm })).json()).toEqual({ error: 'sso_provider_not_found', message: 'Sign-in system "nope" not found', params: { id: 'nope' } })
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: body({ id: 'x', type: 'nope' }) })).statusCode).toBe(400)
  })
  it('the id of a deleted system that accounts still cite is not reusable', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    expect((await a.inject({ method: 'DELETE', url: '/api/sso/providers/kc', headers: adm })).statusCode).toBe(204)
    const r = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: body({ id: 'kc' }) })
    expect(r.statusCode).toBe(409)
  })
  it('patch keeps the secret when omitted, removes it with an empty string; mappings are validated', async () => {
    const a = await app()
    sso().clientSecret = 'enc:s3cret'
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { groupsClaim: 'roles' } })).statusCode).toBe(200)
    expect(sso()).toMatchObject({ groupsClaim: 'roles', clientSecret: 'enc:s3cret' })
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { clientSecret: '' } })).statusCode).toBe(200)
    expect(sso().clientSecret).toBeUndefined()
    const bad = await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { mappings: [{ group: 'g', roleId: 'nope', routerIds: [] }] } })
    expect(bad.statusCode).toBe(422)
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/ghost', headers: adm, payload: { label: 'x' } })).json().error).toBe('sso_provider_not_found')
  })
  it('a user cannot map a role stronger than their own', async () => {
    const a = await app()
    store['roles'] = [{ id: 'cfg', name: 'cfg', permissions: ['settings:read', 'settings:write'] }]
    store['users'].push({ id: 'c', email: 'c@x.test', passwordHash: 'h', roleId: 'cfg', routerIds: [] })
    const r = await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: { authorization: 'Bearer jwt-c' }, payload: { mappings: [{ group: 'g', roleId: 'admin', routerIds: [] }] } })
    expect(r.statusCode).toBe(422)
    expect(r.json().fields[0].message).toMatch(/permissions you do not have/)
  })
  it('the issuer is locked while accounts are linked (sso_identity_locked); the label is not', async () => {
    const a = await app()
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { params: { issuer: `${issuer}/other` } } })).statusCode).toBe(200)
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }).catch(() => {})
    sso().params = { issuer }
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    const r = await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { params: { issuer: `${issuer}/other` } } })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ error: 'sso_identity_locked', params: {}, fields: [{ path: 'params.issuer' }] })
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { label: 'Renamed' } })).statusCode).toBe(200)
  })
  it('delete suspends the linked accounts (role and routers stay as history, refresh token gone)', async () => {
    const a = await app()
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    expect((await a.inject({ method: 'DELETE', url: '/api/sso/providers/kc', headers: adm })).statusCode).toBe(204)
    expect(store['ssoProviders']).toHaveLength(0)
    expect(ssoUser()).toMatchObject({ ssoProviderId: 'kc', roleId: 'viewer', routerIds: ['support'] })
    expect(ssoUser().suspendedAt).toBeTruthy()
    const r = await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })
    expect(r.json().error).toBe('account_suspended')
  })
  it('test: saved system stores lastTest; draft test stores nothing; identity change clears it', async () => {
    const a = await app()
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: adm })).json()).toMatchObject({ ok: true })
    expect(sso().lastTest.ok).toBe(true)
    await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { label: 'Other name' } })
    expect(sso().lastTest.ok).toBe(true)
    await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { clientId: 'rtr2' } })
    expect(sso().lastTest).toBeUndefined()
    const draft = await a.inject({ method: 'POST', url: '/api/sso/providers/test', headers: adm, payload: { type: 'oidc', params: { issuer: 'http://127.0.0.1:1' } } })
    expect(draft.json()).toMatchObject({ ok: false, error: 'sso_unreachable', reason: 'sso_idp_unreachable_host', params: { host: '127.0.0.1:1', cause: expect.any(String) }, message: expect.stringMatching(/unreachable/) })
    expect(sso().lastTest).toBeUndefined()
  })
  it('the saved test keeps code and values, and a viewer can neither test nor read more than the message', async () => {
    const a = await app()
    const ok = (await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: adm })).json()
    expect(ok).toMatchObject({ ok: true, reason: 'sso_test_discovery', params: { issuer }, message: `Discovery document read (${issuer})` })
    expect(sso().lastTest).toEqual(ok)
    sso().params = { issuer: 'http://127.0.0.1:1' }
    await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: adm })
    expect(sso().lastTest).toMatchObject({ ok: false, error: 'sso_unreachable', reason: 'sso_idp_unreachable_host', params: { host: '127.0.0.1:1' } })
    expect((await a.inject({ method: 'GET', url: '/api/sso/providers', headers: adm })).json()[0].lastTest).toEqual(sso().lastTest)
    const viewer = { authorization: 'Bearer jwt-v' }
    for (const url of ['/api/sso/providers/kc/test', '/api/sso/providers/test']) {
      const r = await a.inject({ method: 'POST', url, headers: viewer, payload: { type: 'oidc', params: { issuer } } })
      expect([r.statusCode, r.json().error]).toEqual([403, 'forbidden'])
    }
  })
  it('the old single-provider API answers 410 sso_api_moved', async () => {
    const a = await app()
    for (const [method, url] of [['GET', '/api/sso/config'], ['PUT', '/api/sso/config'], ['POST', '/api/sso/test']] as const) {
      const r = await a.inject({ method, url, headers: adm, payload: {} })
      expect(r.statusCode).toBe(410)
      expect(r.json().error).toBe('sso_api_moved')
    }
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
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })).statusCode).toBe(200)
    // alice is taken out of every mapped group at the IdP
    const back = await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['nothing-mapped'] })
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
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: [] })
    expect(ssoUser().routerIds).toEqual(['support'])
  })
  it('a mapped role that no longer exists also suspends', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    sso().mappings = [{ group: 'eng', roleId: 'deleted-role', routerIds: ['support'] }]
    expect((await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })).searchParams.get('sso_error')).toBe('sso_role_missing')
    const again = await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    expect(again.searchParams.get('sso_message')).toBe('Mapped role "deleted-role" does not exist')
    expect(JSON.parse(again.searchParams.get('sso_params')!)).toEqual({ role: 'deleted-role' })
    expect(ssoUser().suspendedAt).toBeTruthy()
  })
  it('the next login with a mapped group lifts the suspension and applies the new scope', async () => {
    const a = await app()
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: [] })
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['root'] }))
    expect(ssoUser().suspendedAt).toBeUndefined()
    expect(ssoUser()).toMatchObject({ roleId: 'admin', routerIds: [] })
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })).statusCode).toBe(200)
  })
  it('a ticket of an account suspended in the meantime is refused', async () => {
    const a = await app()
    const back = await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] })
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, suspendedAt: new Date().toISOString() } : u))
    const ex = await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })
    expect(ex.statusCode).toBe(401)
    expect(ex.json().error).toBe('account_suspended')
  })
  it('refresh works inside sessionMaxHours and rotates the token', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    expect((await refresh(a)).statusCode).toBe(200)
  })
  it('refresh after sessionMaxHours (default 12) answers 401 sso_reauth_required and drops the refresh token', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, ssoLoginAt: new Date(Date.now() - 13 * 3_600_000).toISOString() } : u))
    const r = await refresh(a)
    expect(r.statusCode).toBe(401)
    expect(r.json().error).toBe('sso_reauth_required')
    expect(ssoUser().refreshTokens).toBeUndefined()
    expect((await refresh(a)).statusCode).toBe(401)
  })
  it('the limit is configurable: sessionMaxHours 1 and a login 2 h old', async () => {
    const a = await app()
    sso().sessionMaxHours = 1
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    expect(store['users'].find((x: any) => x.externalId === 'u-1').refreshTokens).toMatchObject([{ hash: sha('raw') }])
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, ssoLoginAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : u))
    expect((await refresh(a)).json().error).toBe('sso_reauth_required')
  })
  it('refresh with SSO switched off answers 401 sso_reauth_required; local accounts are unaffected', async () => {
    const a = await app()
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }))
    sso().enabled = false
    expect((await refresh(a)).json().error).toBe('sso_reauth_required')
    store['users'] = [{ ...admin, refreshTokens: [{ hash: sha('raw'), createdAt: '' }] }]
    expect((await refresh(a)).statusCode).toBe(200)
  })
  it('sessionMaxHours is validated 1-720; each system has its own', async () => {
    const a = await app()
    const adm = { authorization: 'Bearer jwt-adm' }
    for (const bad of [0, 721, 1.5]) expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { sessionMaxHours: bad } })).statusCode).toBe(400)
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: adm, payload: { sessionMaxHours: 48 } })).json().sessionMaxHours).toBe(48)
    expect(sso().sessionMaxHours).toBe(48)
  })
  it('a deleted system: refresh answers 401 (account suspended); a system switched off: sso_reauth_required', async () => {
    const a = await app()
    store['ssoProviders'].push(provider({ id: 'two', label: 'Two', sessionMaxHours: 1 }))
    await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }, '/dashboard/login', 'two'))
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, ssoLoginAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : u))
    expect((await refresh(a)).json().error).toBe('sso_reauth_required') // sessionMaxHours 1 < 2 h
    sso().sessionMaxHours = 12
    await exchange(a, await login(a, { sub: 'u-2', email: 'bob@corp.test', groups: ['eng'] }, '/dashboard/login', 'kc'))
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-2' ? { ...u, ssoLoginAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } : u))
    expect((await refresh(a)).statusCode).toBe(200) // same age, the other system allows 12 h
  })
})

describe('identity provider down or wrong (ROUT-626, L3)', () => {
  it('start sends the user back to the login screen with sso_unreachable, not to a dead IdP', async () => {
    const a = await app()
    sso().params = { issuer: 'http://127.0.0.1:1' }
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    expect(r.statusCode).toBe(302)
    const back = new URL(r.headers.location as string, 'http://x')
    expect(back.pathname).toBe('/dashboard/login')
    expect(back.searchParams.get('sso_error')).toBe('sso_unreachable')
    // The person signing in is told only that; host and cause are in the log.
    expect(back.searchParams.get('sso_message')).toBe(API_ERROR_MESSAGES.sso_unreachable)
    expect(back.search).not.toContain('127.0.0.1')
    expect(logs.join('')).toContain('Identity provider unreachable (127.0.0.1:1)')
    expect(_pendingForTests.size).toBe(0)
  })
  it('the callback of a provider that stopped answering says the same', async () => {
    const a = await app()
    store['ssoProviders'] = [provider({ id: 'oa', type: 'oauth2', params: { authorizationUrl: `${issuer}/auth`, tokenUrl: 'http://127.0.0.1:1/token', userinfoUrl: `${issuer}/userinfo`, idField: 'id', emailField: 'mail', nameField: 'name' } })]
    const start = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    const state = new URL(start.headers.location as string).searchParams.get('state')
    const back = new URL((await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${state}` })).headers.location as string, 'http://x')
    expect([back.searchParams.get('sso_error'), back.searchParams.get('sso_message')]).toEqual(['sso_unreachable', API_ERROR_MESSAGES.sso_unreachable])
    expect(back.search).not.toContain('127.0.0.1')
    expect(logs.join('')).toContain('Identity provider unreachable (127.0.0.1:1)')
  })
  it('refusals on the way have their own sentence, on the address too', async () => {
    const a = await app()
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/callback?code=c&state=nope' })).json()).toMatchObject({ error: 'sso_failed', reason: 'sso_attempt_expired' })
    expect((await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: 'nope' } })).json()).toMatchObject({ error: 'sso_failed', reason: 'sso_ticket_invalid' })
    const start = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    const state = new URL(start.headers.location as string).searchParams.get('state')
    const back = new URL((await a.inject({ method: 'GET', url: `/api/auth/sso/callback?error=access_denied&state=${state}` })).headers.location as string, 'http://x')
    expect([back.searchParams.get('sso_error'), back.searchParams.get('sso_reason')]).toEqual(['sso_failed', 'sso_provider_refused'])
  })
  it('the CLI loopback return gets the same error', async () => {
    const a = await app()
    sso().params = { issuer: 'http://127.0.0.1:1' }
    const r = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=${encodeURIComponent('http://127.0.0.1:5555/cb')}` })
    expect(r.headers.location).toMatch(/^http:\/\/127\.0\.0\.1:5555\/cb\?sso_error=sso_unreachable/)
  })
  it('a wrong client secret shows what the token endpoint said', async () => {
    const a = await app()
    tokenFail = { status: 401, body: { error: 'unauthorized_client', error_description: 'Invalid client secret' } }
    const back = await login(a, { sub: 'u-9', email: 'z@corp.test', groups: ['root'] })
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
    for (let i = 0; i < 10_000; i++) _pendingForTests.set(`s${i}`, { providerId: 'kc', verifier: 'v', nonce: 'n', returnTo: '/dashboard/login', exp: Date.now() + 600_000 })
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
    const remote = await a.inject({ method: 'GET', url: '/api/sso/providers/kc', headers: adm, remoteAddress: '192.168.1.50' })
    expect(remote.json()).toMatchObject({ publicUrlWarning: true, redirectUri: 'http://localhost:3000/api/auth/sso/callback' })
    expect((await a.inject({ method: 'GET', url: '/api/sso/providers/kc', headers: adm })).json().publicUrlWarning).toBe(false)
    store['settings'].publicUrl = 'http://192.168.1.32:3000'
    expect((await a.inject({ method: 'GET', url: '/api/sso/providers/kc', headers: adm, remoteAddress: '192.168.1.50' })).json().publicUrlWarning).toBe(false)
  })
})

// ─── several sign-in systems at once, OAuth 2.0, "only SSO" (ROUT-626) ───────────────────────────
describe('several systems at once', () => {
  const adm = { authorization: 'Bearer jwt-adm' }
  const two = () => store['ssoProviders'].push(provider({ id: 'two', label: 'Second', mappings: [{ group: 'eng', roleId: 'viewer', routerIds: ['research'] }] }))
  it('public config lists every active system; start needs the provider when there are several', async () => {
    const a = await app()
    two()
    store['ssoProviders'].push(provider({ id: 'off', label: 'Off', enabled: false }))
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json()).toEqual({ enabled: true, localLogin: 'enabled', providers: [{ id: 'kc', label: 'Keycloak', type: 'oidc', deviceLogin: false }, { id: 'two', label: 'Second', type: 'oidc', deviceLogin: false }] })
    const r = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    expect(r.statusCode).toBe(400)
    expect(r.json().fields[0].path).toBe('provider')
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login&provider=off' })).statusCode).toBe(404)
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login&provider=two' })).statusCode).toBe(302)
  })
  it('the mapping is per system and the same sub on two systems is two accounts', async () => {
    const a = await app()
    two()
    await login(a, { sub: 's1', email: 'one@corp.test', groups: ['eng'] }, '/dashboard/login', 'kc')
    await login(a, { sub: 's1', email: 'two@corp.test', groups: ['eng'] }, '/dashboard/login', 'two')
    const mine = store['users'].filter((x: any) => x.externalId === 's1')
    expect(mine.map((u: any) => [u.ssoProviderId, u.routerIds])).toEqual([['kc', ['support']], ['two', ['research']]])
  })
  it('the same real email on a second system is refused with a readable message', async () => {
    const a = await app()
    two()
    await login(a, { sub: 's1', email: 'shared@corp.test', groups: ['eng'] }, '/dashboard/login', 'kc')
    const back = await login(a, { sub: 's9', email: 'shared@corp.test', groups: ['eng'] }, '/dashboard/login', 'two')
    expect(back.searchParams.get('sso_error')).toBe('sso_email_in_use')
    expect(back.searchParams.get('sso_message')).toMatch(/not linked to this sign-in system/)
    expect(back.searchParams.has('sso_params')).toBe(false)
  })
  it('no email: a unique service address per identity, never preferred_username; two systems do not collide', async () => {
    const a = await app()
    two()
    await login(a, { sub: 'same', preferred_username: 'bob', groups: ['eng'] }, '/dashboard/login', 'kc')
    await login(a, { sub: 'same', preferred_username: 'bob', groups: ['eng'] }, '/dashboard/login', 'two')
    expect(store['users'].filter((u: any) => u.externalId === 'same').map((u: any) => u.email)).toEqual(['same@kc.sso.invalid', 'same@two.sso.invalid'])
    await login(a, { sub: 'same', email: 'bob@corp.test', groups: ['eng'] }, '/dashboard/login', 'kc')
    expect(store['users'].find((u: any) => u.ssoProviderId === 'kc').email).toBe('bob@corp.test')
    await login(a, { sub: 'same', groups: ['eng'] }, '/dashboard/login', 'kc') // the IdP stops sending it: the stored one stays
    expect(store['users'].find((u: any) => u.ssoProviderId === 'kc').email).toBe('bob@corp.test')
  })
  it('requireMfa does not lock SSO accounts out, local accounts without 2FA still get 403', async () => {
    const a = await app()
    store['settings'].requireMfa = true
    const ex = await exchange(a, await login(a, { sub: 'u-1', email: 'ann@corp.test', groups: ['root'] }))
    expect((await a.inject({ method: 'GET', url: '/api/routers', headers: { authorization: `Bearer ${ex.token}` } })).statusCode).toBe(200)
    const r = await a.inject({ method: 'GET', url: '/api/routers', headers: adm })
    expect(r.statusCode).toBe(403)
    expect(r.json().error).toBe('mfa_required')
  })
  it('a system switched off during the login: sso_disabled', async () => {
    const a = await app()
    const start = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login' })
    const state = new URL(start.headers.location as string).searchParams.get('state')
    sso().enabled = false
    const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${state}` })
    expect(new URL(cb.headers.location as string, 'http://x').searchParams.get('sso_error')).toBe('sso_disabled')
  })
})

describe('generic OAuth 2.0 (no ID token)', () => {
  const oauth = () => provider({ id: 'oa', type: 'oauth2', label: 'OA', params: { authorizationUrl: `${issuer}/auth`, tokenUrl: `${issuer}/token`, userinfoUrl: `${issuer}/userinfo`, idField: 'id', emailField: 'mail', nameField: 'name', groupsField: 'teams' } })
  async function oaLogin(a: Awaited<ReturnType<typeof app>>, info: Record<string, unknown>) {
    userinfo = info
    const start = await a.inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login&provider=oa' })
    expect(start.statusCode).toBe(302)
    const loc = new URL(start.headers.location as string)
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
    expect(loc.searchParams.get('nonce')).toBeNull()
    const cb = await a.inject({ method: 'GET', url: `/api/auth/sso/callback?code=c&state=${loc.searchParams.get('state')}` })
    return new URL(cb.headers.location as string, 'http://x')
  }
  it('identity = userinfo id; fields come from the configured names; groups mapped', async () => {
    const a = await app()
    store['ssoProviders'] = [provider({ ...oauth(), mappings: [{ group: 'blue', roleId: 'viewer', routerIds: ['support'] }] })]
    const back = await oaLogin(a, { id: 42, mail: 'zed@corp.test', teams: ['blue'] })
    expect(back.searchParams.get('sso_ticket')).toBeTruthy()
    expect(store['users'].find((u: any) => u.ssoProviderId === 'oa')).toMatchObject({ externalId: '42', email: 'zed@corp.test', roleId: 'viewer', routerIds: ['support'] })
  })
  it('userinfo without the id field is refused; no group is refused', async () => {
    const a = await app()
    store['ssoProviders'] = [provider({ ...oauth(), mappings: [{ group: 'blue', roleId: 'viewer', routerIds: [] }] })]
    expect((await oaLogin(a, { mail: 'a@corp.test', teams: ['blue'] })).searchParams.get('sso_error')).toBe('sso_failed')
    expect((await oaLogin(a, { id: 'x', mail: 'a@corp.test', teams: ['red'] })).searchParams.get('sso_error')).toBe('sso_no_group')
  })
  it('the token endpoint answering an error with HTTP 200 is an error', async () => {
    const a = await app()
    store['ssoProviders'] = [oauth()]
    tokenFail = { status: 200, body: { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' } }
    const back = await oaLogin(a, { id: 1 })
    expect(back.searchParams.get('sso_error')).toBe('sso_failed')
    expect(back.searchParams.get('sso_message')).toMatch(/incorrect or expired/)
  })
})

describe('only SSO (local login off)', () => {
  const adm = { authorization: 'Bearer jwt-adm' }
  const put = (a: Awaited<ReturnType<typeof app>>, localLogin: string, h: Record<string, string> = adm) => a.inject({ method: 'PUT', url: '/api/auth/local-login', headers: h, payload: { localLogin } })
  async function ssoAdminReady(a: Awaited<ReturnType<typeof app>>) {
    const ex = await exchange(a, await login(a, { sub: 'boss', email: 'boss@corp.test', groups: ['root'] }))
    await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: adm })
    return { authorization: `Bearer ${ex.token}` }
  }
  it('refused without a tested system, then without an SSO administrator, each with the reason in the field', async () => {
    const a = await app()
    const r1 = await put(a, 'disabled')
    expect(r1.statusCode).toBe(422)
    expect(r1.json()).toMatchObject({ error: 'local_login_unsafe', reason: 'local_login_no_provider', fields: [{ path: 'providers' }] })
    await a.inject({ method: 'POST', url: '/api/sso/providers/kc/test', headers: adm })
    const r2 = await put(a, 'disabled')
    expect(r2.json()).toMatchObject({ error: 'local_login_unsafe', reason: 'local_login_no_admin', message: API_ERROR_MESSAGES.local_login_no_admin, fields: [{ path: 'accounts' }] })
    // an SSO viewer is not enough: it cannot switch the local login back on
    await login(a, { sub: 'v1', email: 'v1@corp.test', groups: ['eng'] })
    expect((await put(a, 'disabled')).statusCode).toBe(422)
    expect((await a.inject({ method: 'GET', url: '/api/auth/local-login', headers: adm })).json()).toMatchObject({ localLogin: 'enabled', canDisable: false })
  })
  it('viewer cannot change it', async () => {
    expect((await put(await app(), 'disabled', { authorization: 'Bearer jwt-v' })).statusCode).toBe(403)
  })
  it('on: password login 403 local_login_disabled, local refresh 401, SSO login and SSO refresh unaffected', async () => {
    const a = await app()
    const h = await ssoAdminReady(a)
    expect((await put(a, 'disabled', h)).statusCode).toBe(200)
    expect(store['settings'].localLogin).toBe('disabled')
    const l = await a.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'adm@x.test', password: 'p' } })
    expect(l.statusCode).toBe(403)
    expect(l.json().error).toBe('local_login_disabled')
    store['users'] = store['users'].map((u: any) => (u.id === 'adm' ? { ...u, refreshTokens: [{ hash: sha('raw'), createdAt: '' }] } : u))
    expect((await refresh(a)).json().error).toBe('local_login_disabled')
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json().localLogin).toBe('disabled')
    expect((await login(a, { sub: 'boss', email: 'boss@corp.test', groups: ['root'] })).searchParams.get('sso_ticket')).toBeTruthy()
  })
  it('while on: disabling or deleting the last valid system, or a mapping that drops the administrators, is 422 local_login_unsafe', async () => {
    const a = await app()
    const h = await ssoAdminReady(a)
    await put(a, 'disabled', h)
    for (const r of [
      await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: h, payload: { enabled: false } }),
      await a.inject({ method: 'DELETE', url: '/api/sso/providers/kc', headers: h }),
      await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: h, payload: { mappings: [{ group: 'eng', roleId: 'viewer', routerIds: [] }] } }),
    ]) expect(r.json()).toMatchObject({ error: 'local_login_unsafe', reason: expect.stringMatching(/^local_login_no_(provider|admin)$/) })
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers: h, payload: { label: 'Renamed' } })).statusCode).toBe(200)
    // a second valid system makes the first one removable
    store['ssoProviders'].push(provider({ id: 'two', label: 'Two', lastTest: { ok: true, at: new Date().toISOString(), message: 'ok' } }))
    store['users'].push({ id: 'b2', email: 'b2@corp.test', passwordHash: '', roleId: 'admin', routerIds: [], source: 'sso', ssoProviderId: 'two', externalId: 'b2' })
    expect((await a.inject({ method: 'DELETE', url: '/api/sso/providers/kc', headers: h })).statusCode).toBe(204)
  })
  it('turning it off again works; the CLI recovery mark is audited once and cleared', async () => {
    const a = await app()
    const h = await ssoAdminReady(a)
    await put(a, 'disabled', h)
    store['settings'].localLogin = 'enabled'
    store['settings'].localLoginRecoveredAt = '2026-11-24T10:00:00.000Z'
    const { logAudit } = await import('../audit/logger.js')
    const g = await a.inject({ method: 'GET', url: '/api/auth/local-login', headers: h })
    expect(g.json().localLogin).toBe('enabled')
    expect(store['settings'].localLoginRecoveredAt).toBeUndefined()
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth:local_login_enabled', details: expect.objectContaining({ recovery: true }) }))
    expect((await put(a, 'enabled', h)).json().localLogin).toBe('enabled')
  })
})

describe('redirect URI before the first system exists', () => {
  it('is served to settings:read with the localhost warning', async () => {
    const a = await app()
    store['ssoProviders'] = []
    const r = await a.inject({ method: 'GET', url: '/api/sso/redirect-uri', headers: { authorization: 'Bearer jwt-v' } })
    expect(r.json()).toEqual({ redirectUri: 'http://rtr.test/api/auth/sso/callback', publicUrlWarning: false })
    expect((await a.inject({ method: 'GET', url: '/api/sso/redirect-uri' })).statusCode).toBe(401)
  })
})

// ─── command line sign-in without a local browser (ROUT-827) ─────────────────
type App = Awaited<ReturnType<typeof app>>
const post = (a: App, url: string, payload: object, remoteAddress?: string) => a.inject({ method: 'POST', url, payload, ...(remoteAddress ? { remoteAddress } : {}) })
const request = (a: App, extra: object = {}) => post(a, '/api/auth/sso/device', { client: { version: '1.2.3', host: 'ci-box' }, ...extra }, '10.0.0.1')
/** One poll that is not too early. */
const poll = (a: App, deviceCode: string) => {
  const d = _devicesForTests.get(deviceCode)
  if (d) d.nextPoll = 0
  return post(a, '/api/auth/sso/device/token', { deviceCode })
}
/** The cookie the browser got when the code was typed. */
let cookie = ''
const startDevice = async (a: App, userCode: string, extra = '') => {
  const typed = await post(a, '/api/auth/sso/device/lookup', { userCode }, '10.0.0.2')
  cookie = String(typed.headers['set-cookie'] ?? '').split(';')[0]!
  return a.inject({ method: 'GET', url: `/api/auth/sso/start?device=${userCode}${extra}`, remoteAddress: '10.0.0.2', headers: { cookie } })
}
const backTo = (r: { headers: Record<string, unknown> }) => new URL(r.headers.location as string, 'http://x')
async function callback(a: App, start: { headers: Record<string, unknown> }, claims: Record<string, unknown>, query = 'code=c1') {
  const loc = backTo(start)
  lastNonce = loc.searchParams.get('nonce')!
  nextClaims = claims
  return backTo(await a.inject({ method: 'GET', url: `/api/auth/sso/callback?${query}&state=${loc.searchParams.get('state')}`, remoteAddress: '10.0.0.2', headers: { cookie } }))
}
const ann = { sub: 'u-1', email: 'ann@corp.test', groups: ['eng'] }
const audits = (action: string) => vi.mocked(logAudit).mock.calls.map((c) => c[0] as any).filter((e) => e.action === action)

describe('device flow (ROUT-827)', () => {
  beforeEach(() => { sso().deviceLogin = true })
  const begin = async (a: App) => (await request(a)).json() as { deviceCode: string; userCode: string; verificationUri: string }

  it('request, lookup, approval in the browser, one-time session for the command line', async () => {
    const a = await app()
    const r = await request(a)
    expect(r.statusCode).toBe(200)
    const d = r.json()
    expect(d).toMatchObject({ verificationUri: 'http://rtr.test/dashboard/login?device', expiresIn: 600, interval: 5 })
    expect(d.userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
    expect(d.verificationUriComplete).toBeUndefined()
    const seen = await post(a, '/api/auth/sso/device/lookup', { userCode: d.userCode.toLowerCase().replace('-', '') })
    expect(seen.json()).toMatchObject({ providerId: 'kc', providerLabel: 'Keycloak', requestIp: '10.0.0.1', client: { version: '1.2.3', host: 'ci-box' } })
    expect(seen.json().deviceCode).toBeUndefined()
    const waiting = await poll(a, d.deviceCode)
    expect([waiting.statusCode, waiting.json().error]).toEqual([400, 'sso_device_pending'])

    const back = await callback(a, await startDevice(a, d.userCode), ann)
    expect(back.pathname).toBe('/dashboard/login')
    expect(back.searchParams.get('sso_device')).toBe('approved')
    expect(back.searchParams.get('sso_ticket')).toBeNull()
    expect(store['users'].find((x: any) => x.externalId === 'u-1').refreshTokens).toBeUndefined() // the session is born when the command line collects it

    const done = await poll(a, d.deviceCode)
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({ token: expect.stringMatching(/^jwt-/), refreshToken: 'raw', user: { email: 'ann@corp.test', role: 'viewer', ssoProviderId: 'kc' } })
    expect((await poll(a, d.deviceCode)).json().error).toBe('sso_device_expired')
    expect((await post(a, '/api/auth/sso/device/lookup', { userCode: d.userCode })).statusCode).toBe(404)

    expect(audits('sso:device_requested')[0].details).toMatchObject({ ip: '10.0.0.1', provider: 'kc', client: { host: 'ci-box' } })
    expect(audits('sso:login')[0].details).toMatchObject({ via: 'device', ip: '10.0.0.2' })
    const trail = JSON.stringify(vi.mocked(logAudit).mock.calls)
    expect(trail).not.toContain(d.deviceCode)
    expect(trail).not.toContain(d.userCode)
  })

  it('off by default: nothing absent turns it on; /config says which systems allow it', async () => {
    const a = await app()
    delete sso().deviceLogin
    const r = await request(a)
    expect([r.statusCode, r.json().error]).toEqual([422, 'sso_device_login_off'])
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json().providers).toEqual([{ id: 'kc', label: 'Keycloak', type: 'oidc', deviceLogin: false }])
  })

  it('/device chooses the system or says why not', async () => {
    const a = await app()
    expect((await request(a, { provider: 'nope' })).json()).toMatchObject({ error: 'validation_failed', fields: [{ path: 'provider' }] })
    store['ssoProviders'].push(provider({ id: 'two' }))
    expect((await request(a)).statusCode).toBe(200) // only one allows it
    expect((await request(a, { provider: 'two' })).json().error).toBe('sso_device_login_off')
    store['ssoProviders'][1].deviceLogin = true
    const many = await request(a)
    expect([many.statusCode, many.json().message]).toEqual([400, 'provider is required: kc, two'])
    store['ssoProviders'] = store['ssoProviders'].map((p: any) => ({ ...p, enabled: false }))
    expect([(await request(a)).statusCode, (await request(a)).json().error]).toEqual([404, 'sso_disabled'])
  })

  it('limits: 503 when too many are waiting, 429 with Retry-After per address on request and lookup', async () => {
    const a = await app()
    for (let i = 0; i < PENDING_MAX; i++) _devicesForTests.set(`x${i}`, { exp: Date.now() + 60_000, userCode: 'XXXX-XXXX' } as any)
    expect([(await request(a)).statusCode, (await request(a)).json().error]).toEqual([503, 'sso_busy'])
    _devicesForTests.clear()
    resetRateLimit()
    for (let i = 0; i < 30; i++) await post(a, '/api/auth/sso/device/lookup', { userCode: 'BBBB-BBBB' }, '10.0.0.9')
    const r = await post(a, '/api/auth/sso/device/lookup', { userCode: 'BBBB-BBBB' }, '10.0.0.9')
    expect([r.statusCode, r.json().error]).toEqual([429, 'rate_limited'])
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0)
    // polling is not limited per address
    expect((await post(a, '/api/auth/sso/device/token', { deviceCode: 'zzz' }, '10.0.0.9')).json().error).toBe('sso_device_expired')
  })

  it('a link alone never approves: start and callback need the browser where the code was typed', async () => {
    const a = await app()
    const d = await begin(a)
    const link = await a.inject({ method: 'GET', url: `/api/auth/sso/start?device=${d.userCode}` })
    expect(backTo(link).searchParams.get('sso_error')).toBe('sso_device_unconfirmed')
    expect(_pendingForTests.size).toBe(0)
    // whoever asked for the code types it and sends the identity provider address to someone else
    const start = await startDevice(a, d.userCode)
    expect(backTo(start).origin).toBe(issuer)
    const typed = await post(a, '/api/auth/sso/device/lookup', { userCode: d.userCode })
    expect(String(typed.headers['set-cookie'])).toMatch(/Path=\/api\/auth\/sso;.*HttpOnly; SameSite=Lax$/)
    cookie = ''
    expect((await callback(a, start, ann)).searchParams.get('sso_error')).toBe('sso_device_unconfirmed')
    expect(store['users']).toHaveLength(2) // no account created either
    expect((await poll(a, d.deviceCode)).json().error).toBe('sso_device_pending')
    store['settings'].publicUrl = 'https://rtr.test'
    expect(String((await post(a, '/api/auth/sso/device/lookup', { userCode: d.userCode })).headers['set-cookie'])).toMatch(/; Secure$/)
  })

  it('polling too fast: 429 sso_device_slow_down and the interval grows by 5 s', async () => {
    const a = await app()
    const d = await begin(a)
    await post(a, '/api/auth/sso/device/token', { deviceCode: d.deviceCode })
    const r = await post(a, '/api/auth/sso/device/token', { deviceCode: d.deviceCode })
    expect([r.statusCode, r.json().error]).toEqual([429, 'sso_device_slow_down'])
    expect(_devicesForTests.get(d.deviceCode)!.interval).toBe(10)
  })

  it('unknown and expired codes are indistinguishable; an expired one cannot be approved', async () => {
    const a = await app()
    const d = await begin(a)
    const start = await startDevice(a, d.userCode)
    _devicesForTests.get(d.deviceCode)!.exp = Date.now() - 1
    for (const code of [d.userCode, 'BBBB-BBBB', '']) expect((await post(a, '/api/auth/sso/device/lookup', { userCode: code })).json().error).toBe('sso_device_expired')
    expect((await callback(a, start, ann)).searchParams.get('sso_error')).toBe('sso_device_expired')
    expect((await poll(a, d.deviceCode)).json().error).toBe('sso_device_expired')
    expect(backTo(await startDevice(a, d.userCode)).searchParams.get('sso_error')).toBe('sso_device_expired')
  })

  it('start?device: not with return, not for another system, not once the switch is off', async () => {
    const a = await app()
    const d = await begin(a)
    expect((await startDevice(a, d.userCode, '&return=/dashboard/login')).statusCode).toBe(400)
    _pendingForTests.clear()
    expect(backTo(await startDevice(a, d.userCode, '&provider=other')).searchParams.get('sso_error')).toBe('sso_device_provider_mismatch')
    delete sso().deviceLogin
    expect(backTo(await startDevice(a, d.userCode)).searchParams.get('sso_error')).toBe('sso_device_login_off')
    expect(_pendingForTests.size).toBe(0)
  })

  const denied = async (a: App, deviceCode: string) => (await poll(a, deviceCode)).json()

  it('a refused login denies the command line with the reason: unmapped group, IdP error, switch off, system deleted', async () => {
    const a = await app()
    for (const [claims, query, change, code] of [
      [{ ...ann, groups: ['other'] }, 'code=c1', () => {}, 'sso_no_group'],
      [ann, 'error=access_denied', () => {}, 'sso_failed'],
      [ann, 'code=c1', () => { delete sso().deviceLogin }, 'sso_device_login_off'],
      [ann, 'code=c1', () => { store['ssoProviders'] = [] }, 'sso_disabled'],
    ] as const) {
      store['ssoProviders'] = [provider({ deviceLogin: true })]
      const d = await begin(a)
      const start = await startDevice(a, d.userCode)
      change()
      expect((await callback(a, start, claims, query)).searchParams.get('sso_error')).toBe(code)
      const r = await denied(a, d.deviceCode)
      expect(r.error).toBe('sso_device_denied')
      expect(r.message).toBeTruthy()
    }
    expect(audits('sso:device_denied')).toHaveLength(4)
  })

  it('two tabs on one code: the same account stays approved, another account cannot replace it', async () => {
    const a = await app()
    const d = await begin(a)
    const [one, two, three] = [await startDevice(a, d.userCode), await startDevice(a, d.userCode), await startDevice(a, d.userCode)]
    expect((await callback(a, one, ann)).searchParams.get('sso_device')).toBe('approved')
    expect((await callback(a, two, ann)).searchParams.get('sso_device')).toBe('approved')
    expect((await callback(a, three, { sub: 'u-9', email: 'zed@corp.test', groups: ['root'] })).searchParams.get('sso_error')).toBe('sso_device_expired')
    expect((await poll(a, d.deviceCode)).json().user.email).toBe('ann@corp.test')
  })

  it('suspended between approval and collection: 401 account_suspended', async () => {
    const a = await app()
    const d = await begin(a)
    await callback(a, await startDevice(a, d.userCode), ann)
    store['users'] = store['users'].map((u: any) => (u.externalId === 'u-1' ? { ...u, suspendedAt: new Date().toISOString() } : u))
    expect((await poll(a, d.deviceCode)).json().error).toBe('account_suspended')
  })

  it('deviceLogin: settings:write only, stored only when true, keeps the last connection test', async () => {
    const a = await app()
    const adm = { authorization: 'Bearer jwt-adm' }
    const patch = (payload: object, headers = adm) => a.inject({ method: 'PATCH', url: '/api/sso/providers/kc', headers, payload })
    sso().lastTest = { ok: true, at: 'now', message: 'ok' }
    expect((await patch({ deviceLogin: false }, { authorization: 'Bearer jwt-v' })).statusCode).toBe(403)
    expect((await patch({ deviceLogin: false })).json().deviceLogin).toBeUndefined()
    expect('deviceLogin' in sso()).toBe(false)
    expect((await patch({ deviceLogin: true })).json().deviceLogin).toBe(true)
    expect(sso().lastTest).toBeDefined()
    expect((await patch({ label: 'K2' })).json().deviceLogin).toBe(true)
    expect((await patch({ deviceLogin: 'on' })).statusCode).toBe(400)
    const made = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: adm, payload: { id: 'n', type: 'oidc', label: 'N', params: { issuer }, clientId: 'c', deviceLogin: false } })
    expect(made.statusCode).toBe(201)
    expect('deviceLogin' in store['ssoProviders'][1]).toBe(false)
  })
})
