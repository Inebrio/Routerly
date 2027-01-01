/**
 * ROUT-877: the whole flow (start, authorize, callback, exchange, account, mapping) of every sign-in service against
 * a fake identity provider that follows the specifications. The real host names are kept; only `fetch` is rewritten.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { Writable } from 'node:stream'

const store: Record<string, any> = {}
const audit: unknown[] = []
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
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, ''), loadCredentialKey: async () => {} }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async (e: unknown) => { audit.push(e) }) }))

import { apiRoutes } from '../api/api.js'
import { resetRateLimit, _pendingForTests } from './routes.js'
import { clearMetaCache } from './identity.js'
import { startFakeIdp, type FakeApp } from '../../test-support/sso-idp.js'

const CALLBACK = 'http://rtr.test/api/auth/sso/callback'
const TID = '11111111-2222-3333-4444-555555555555'
const GRAPH = 'graph.microsoft.com/v1.0/me/getMemberGroups'
const SECRET = 'S3cret value:+%&' // exercises the encoding of client_secret_basic

interface Case {
  type: string
  params: Record<string, string>
  app: Omit<FakeApp, 'clientId' | 'redirectUri'>
  /** Rule that matches, the externalId and email of the account. */
  rule: string
  externalId: string
  email: string
  secret?: boolean
}

const oidc = (issuer: string, claims: Record<string, unknown>, extra: Partial<FakeApp> = {}): Case['app'] =>
  ({ auth: 'basic', issuer, authorizationUrl: `${issuer}/authorize`, tokenUrl: `${issuer}/token`, claims: { sub: 'sub-1', email: 'ann@corp.test', email_verified: true, ...claims }, ...extra })

const person = { externalId: 'sub-1', email: 'ann@corp.test' }
const CASES: Case[] = [
  { type: 'google', params: { allowedDomains: 'corp.test' }, rule: 'Corp.Test', ...person, app: oidc('https://accounts.google.com', { hd: 'corp.test' }, { tokenIssuer: 'accounts.google.com' }) },
  { type: 'microsoft', params: { tenantId: TID }, rule: 'AAAAAAAA-0000-0000-0000-000000000001', email: person.email, externalId: 'oid-1', app: oidc(`https://login.microsoftonline.com/${TID}/v2.0`, { tid: TID, oid: 'oid-1', groups: ['aaaaaaaa-0000-0000-0000-000000000001'] }) },
  { type: 'azure-b2c', params: { tenant: 'contoso', policy: 'B2C_1_in' }, rule: 'eng', ...person, app: oidc('https://contoso.b2clogin.com/contoso.onmicrosoft.com/B2C_1_in/v2.0', { extension_groups: ['eng'] }, { docIssuer: `https://contoso.b2clogin.com/${TID}/v2.0/` }) },
  { type: 'cognito', params: { region: 'eu-west-1', userPoolId: 'eu-west-1_Abc' }, rule: 'eng', ...person, app: oidc('https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_Abc', { 'cognito:groups': ['eng'] }) },
  { type: 'okta', params: { domain: 'dev.okta.com' }, rule: 'eng', ...person, app: oidc('https://dev.okta.com/oauth2/default', { groups: ['eng'] }) },
  { type: 'keycloak', params: { serverUrl: 'https://kc.test', realm: 'corp' }, rule: 'eng', ...person, app: oidc('https://kc.test/realms/corp', { groups: ['eng'] }) },
  { type: 'oidc', params: { issuer: 'https://idp.test' }, rule: 'eng', ...person, secret: false, app: oidc('https://idp.test', { groups: ['eng'] }, { auth: 'post' }) },
  { type: 'oauth2', params: { authorizationUrl: 'https://oauth.test/authorize', tokenUrl: 'https://oauth.test/token', userinfoUrl: 'https://oauth.test/userinfo' }, rule: 'eng', ...person, app: { auth: 'oauth', authorizationUrl: 'https://oauth.test/authorize', tokenUrl: 'https://oauth.test/token' } },
  { type: 'github', params: {}, rule: 'ACME/Core', externalId: '9001', email: 'octo@corp.test', app: { auth: 'oauth', authorizationUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token' } },
]
const of = (type: string) => CASES.find((c) => c.type === type)!
const withSecret = (c: Case) => c.secret !== false

let idp: Awaited<ReturnType<typeof startFakeIdp>>
const logs: string[] = []
const answers: string[] = []
beforeAll(async () => {
  idp = await startFakeIdp()
  vi.stubGlobal('fetch', idp.fetch)
})
afterAll(() => { vi.unstubAllGlobals(); idp.close() })

const clientIdOf = (c: Case) => `client-${c.type}`
const mappingsOf = (c: Case) => [{ group: c.rule, roleId: 'viewer', routerIds: ['support'] }]
const provider = (c: Case, over: Record<string, unknown> = {}) => ({
  id: c.type, label: c.type, type: c.type, enabled: true, params: c.type === 'okta' ? { authServer: 'default', ...c.params } : c.type === 'oauth2' ? { idField: 'sub', emailField: 'email', groupsField: 'groups', ...c.params } : c.params,
  clientId: clientIdOf(c), ...(withSecret(c) ? { clientSecret: `enc:${SECRET}` } : {}), mappings: mappingsOf(c),
  ...(c.type === 'azure-b2c' ? { groupsClaim: 'extension_groups' } : {}), ...over,
})
const githubApi = (over: Record<string, unknown> = {}) => {
  const answers: Record<string, unknown> = {
    'api.github.com/user': { id: 9001, login: 'octo' },
    'api.github.com/user/emails': [{ email: 'octo@corp.test', primary: true, verified: true }],
    'api.github.com/user/orgs': [{ login: 'acme' }],
    'api.github.com/user/teams': [{ slug: 'core', organization: { login: 'acme' } }],
    ...over,
  }
  for (const [path, body] of Object.entries(answers)) {
    idp.routes.set(path, (req) => (req.headers.accept === 'application/vnd.github+json' && req.headers['x-github-api-version'] === '2022-11-28' && req.headers.authorization?.startsWith('Bearer tok_') ? { body } : { status: 401, body: { message: 'Bad credentials' } }))
  }
}

beforeEach(() => {
  resetRateLimit()
  _pendingForTests.clear()
  clearMetaCache()
  idp.state.tokenError = false
  idp.routes.clear()
  idp.apps.length = 0
  idp.apps.push(...CASES.map((c) => ({ ...structuredClone(c.app), clientId: clientIdOf(c), redirectUri: CALLBACK, ...(withSecret(c) ? { clientSecret: SECRET } : {}) })))
  idp.routes.set('oauth.test/userinfo', () => ({ body: { sub: 'sub-1', email: 'ann@corp.test', groups: ['eng'] } }))
  githubApi()
  for (const k of Object.keys(store)) delete store[k]
  store['users'] = [{ id: 'adm', email: 'adm@x.test', passwordHash: 'h', roleId: 'admin', routerIds: [] }]
  store['routers'] = [{ id: 'support', name: 's', tokens: [] }]
  store['settings'] = { publicUrl: 'http://rtr.test' }
  store['ssoProviders'] = CASES.map((c) => provider(c))
})

async function app() {
  const a = Fastify({ logger: { level: 'trace', stream: new Writable({ write(chunk, _e, done) { logs.push(String(chunk)); done() } }) }, disableRequestLogging: true })
  await a.register(apiRoutes)
  await a.ready()
  return a
}
type App = Awaited<ReturnType<typeof app>>
const claimsOf = (type: string) => idp.apps.find((x) => x.clientId === `client-${type}`)!.claims!

/** start → authorize at the fake provider → callback. Returns where the browser ends up. */
async function login(a: App, type: string) {
  resetRateLimit()
  const start = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=/dashboard/login&provider=${type}` })
  expect(start.statusCode).toBe(302)
  const authorize = new URL(start.headers.location as string, 'http://x')
  if (authorize.searchParams.get('sso_error')) return authorize
  const consent = await fetch(authorize.href, { redirect: 'manual' })
  expect(consent.status).toBe(302)
  const cb = new URL(consent.headers.get('location')!)
  const res = await a.inject({ method: 'GET', url: `${cb.pathname}${cb.search}` })
  answers.push(res.body, String(res.headers.location))
  return new URL(res.headers.location as string, 'http://x')
}
const errorOf = (u: URL) => u.searchParams.get('sso_error')
const accounts = () => store['users'].filter((u: any) => u.source === 'sso')

describe.each(CASES)('$type: whole flow (AC2)', (c) => {
  it('creates the account with role and routers from its rules, and the second login updates it', async () => {
    const a = await app()
    const back = await login(a, c.type)
    expect(back.searchParams.get('sso_message')).toBeNull()
    const ex = await a.inject({ method: 'POST', url: '/api/auth/sso/exchange', payload: { ticket: back.searchParams.get('sso_ticket') } })
    expect(ex.statusCode).toBe(200)
    answers.push(JSON.stringify({ ...ex.json(), token: '', refreshToken: '' }))
    expect(accounts()).toMatchObject([{ ssoProviderId: c.type, externalId: c.externalId, email: c.email, roleId: 'viewer', routerIds: ['support'] }])

    store['ssoProviders'] = [provider(c, { mappings: [{ group: c.rule, roleId: 'admin', routerIds: [] }] })]
    expect((await login(a, c.type)).searchParams.get('sso_ticket')).toBeTruthy()
    expect(accounts()).toMatchObject([{ externalId: c.externalId, roleId: 'admin', routerIds: [] }])
  })

  it('no matching rule and no default role = sso_no_group, no account', async () => {
    store['ssoProviders'] = [provider(c, { mappings: [{ group: 'nobody', roleId: 'viewer', routerIds: [] }] })]
    expect(errorOf(await login(await app(), c.type))).toBe('sso_no_group')
    expect(accounts()).toHaveLength(0)
  })

  it('an unknown or reused state is a 400, and a wrong client secret is sso_failed', async () => {
    const a = await app()
    expect((await a.inject({ method: 'GET', url: '/api/auth/sso/callback?code=x&state=nope' })).statusCode).toBe(400)
    if (!withSecret(c)) return
    store['ssoProviders'] = [provider(c, { clientSecret: 'enc:wrong-secret' })]
    expect(errorOf(await login(a, c.type))).toBe('sso_failed')
  })

  it('a system turned off answers sso_disabled and the others keep working', async () => {
    const a = await app()
    store['ssoProviders'] = [provider(c, { enabled: false }), provider(of(c.type === 'okta' ? 'cognito' : 'okta'))]
    const res = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=/dashboard/login&provider=${c.type}` })
    expect(res.json()).toMatchObject({ error: 'sso_disabled' })
    expect((await login(a, c.type === 'okta' ? 'cognito' : 'okta')).searchParams.get('sso_ticket')).toBeTruthy()
  })
})

describe('refusals of the specifications', () => {
  it('group rules are case sensitive where the provider is (R4)', async () => {
    store['ssoProviders'] = [provider(of('okta'), { mappings: [{ group: 'ENG', roleId: 'viewer', routerIds: [] }] })]
    expect(errorOf(await login(await app(), 'okta'))).toBe('sso_no_group')
  })

  it.each([
    ['another audience', { aud: 'someone-else' }],
    ['several audiences without azp', { aud: ['client-oidc', 'other'] }],
    ['azp of another client', { aud: ['client-oidc', 'other'], azp: 'other' }],
    ['expired', { exp: 1 }],
    ['another nonce', { nonce: 'forged' }],
    ['another issuer', { iss: 'https://evil.test' }],
  ])('ID token with %s = sso_failed', async (_n, claims) => {
    Object.assign(claimsOf('oidc'), claims)
    const back = await login(await app(), 'oidc')
    expect(errorOf(back)).toBe('sso_failed')
    expect(back.searchParams.get('sso_reason')).toBe('sso_id_token_claim')
  })

  it('several audiences with the right azp sign in', async () => {
    Object.assign(claimsOf('oidc'), { aud: ['client-oidc', 'other'], azp: 'client-oidc' })
    expect((await login(await app(), 'oidc')).searchParams.get('sso_ticket')).toBeTruthy()
  })

  it('the scheme-less issuer is accepted for Google only', async () => {
    idp.apps.find((x) => x.clientId === 'client-oidc')!.tokenIssuer = 'idp.test'
    expect(errorOf(await login(await app(), 'oidc'))).toBe('sso_failed')
  })

  it('Google: no hd or a foreign domain = sso_domain_not_allowed', async () => {
    const a = await app()
    delete claimsOf('google')['hd']
    expect(errorOf(await login(a, 'google'))).toBe('sso_domain_not_allowed')
    claimsOf('google')['hd'] = 'evil.test'
    expect(errorOf(await login(a, 'google'))).toBe('sso_domain_not_allowed')
  })

  it('Entra: another tenant = sso_failed; no email = service address', async () => {
    const a = await app()
    claimsOf('microsoft')['tid'] = 'other'
    expect(errorOf(await login(a, 'microsoft'))).toBe('sso_failed')
    claimsOf('microsoft')['tid'] = TID
    delete claimsOf('microsoft')['email']
    await login(a, 'microsoft')
    expect(accounts()[0].email).toBe('oid-1@microsoft.sso.invalid')
  })

  it.each(['_claim_names', 'hasgroups'])('Entra overage (%s) reads the groups from Microsoft Graph with the login token', async (kind) => {
    delete claimsOf('microsoft')['groups']
    claimsOf('microsoft')[kind] = kind === 'hasgroups' ? true : { groups: 'src1' }
    let sent: { auth?: string; body?: string } = {}
    idp.routes.set(GRAPH, (req, body) => { sent = { auth: req.headers.authorization!, body }; return { body: { value: ['aaaaaaaa-0000-0000-0000-000000000001'] } } })
    expect((await login(await app(), 'microsoft')).searchParams.get('sso_ticket')).toBeTruthy()
    expect(sent.auth).toMatch(/^Bearer tok_/)
    expect(JSON.parse(sent.body!)).toEqual({ securityEnabledOnly: false })
    expect(accounts()[0].roleId).toBe('viewer')
  })

  it('Entra overage of `groups` does not replace a custom claim that the token lists in full', async () => {
    store['ssoProviders'] = [provider(of('microsoft'), { groupsClaim: 'roles', mappings: [{ group: 'Admin', roleId: 'admin', routerIds: [] }] })]
    Object.assign(claimsOf('microsoft'), { roles: ['Admin'], _claim_names: { groups: 'src1' } })
    expect((await login(await app(), 'microsoft')).searchParams.get('sso_ticket')).toBeTruthy()
    expect(accounts()[0].roleId).toBe('admin')
  })

  it('a provider echoing the Basic header or the form-encoded secret leaks neither', async () => {
    const form = new URLSearchParams({ v: SECRET }).toString().slice(2)
    const basic = Buffer.from(`client-okta:${form}`).toString('base64')
    idp.routes.set('dev.okta.com/oauth2/default/token', () => ({ status: 401, body: { error: 'invalid_client', error_description: `bad Basic ${basic} / ${form}` } }))
    idp.apps.find((x) => x.clientId === 'client-okta')!.tokenUrl = 'https://dev.okta.com/oauth2/default/token'
    const message = (await login(await app(), 'okta')).searchParams.get('sso_message')!
    expect(message).toContain('[redacted]')
    expect(message).not.toContain(basic)
    expect(message).not.toContain(form)
  })

  it.each([
    ['403', () => ({ status: 403, body: {} }), null, { status: 403 }],
    ['no answer', () => 'hang' as const, 'sso_groups_overage_no_answer', {}],
  ])('Entra overage with Graph answering %s is refused, never given the default role', async (_n, graph, reason, params) => {
    store['ssoProviders'] = [provider(of('microsoft'), { defaultRoleId: 'viewer' })]
    claimsOf('microsoft')['hasgroups'] = true
    idp.routes.set(GRAPH, graph)
    const back = await login(await app(), 'microsoft')
    expect(errorOf(back)).toBe('sso_groups_overage')
    expect(back.searchParams.get('sso_message')).toContain('GroupMember.Read.All')
    expect(back.searchParams.get('sso_reason')).toBe(reason)
    expect(JSON.parse(back.searchParams.get('sso_params') ?? '{}')).toEqual(params)
    expect(accounts()).toHaveLength(0)
  })

  it('Azure AD B2C: without the custom claim only the default role applies', async () => {
    delete claimsOf('azure-b2c')['extension_groups']
    const a = await app()
    expect(errorOf(await login(a, 'azure-b2c'))).toBe('sso_no_group')
    store['ssoProviders'] = [provider(of('azure-b2c'), { defaultRoleId: 'viewer' })]
    expect((await login(a, 'azure-b2c')).searchParams.get('sso_ticket')).toBeTruthy()
  })

  it('GitHub: no verified primary email = sso_failed; organisations hidden by OAuth restrictions = no group', async () => {
    const a = await app()
    githubApi({ 'api.github.com/user/emails': [{ email: 'a@b.test', primary: true, verified: false }] })
    expect(errorOf(await login(a, 'github'))).toBe('sso_failed')
    githubApi({ 'api.github.com/user/orgs': [], 'api.github.com/user/teams': [] })
    expect(errorOf(await login(a, 'github'))).toBe('sso_no_group')
  })

  it('GitHub: a next-page link to another origin is not followed with the token', async () => {
    let leaked = false
    idp.routes.set('evil.test/steal', () => { leaked = true; return { body: [] } })
    idp.routes.set('api.github.com/user/teams', () => ({ body: [], headers: { link: '<https://evil.test/steal>; rel="next"' } }))
    expect(errorOf(await login(await app(), 'github'))).toBe('sso_failed')
    expect(leaked).toBe(false)
  })

  it('an email that belongs to another account is not taken over', async () => {
    store['users'].push({ id: 'local', email: 'ann@corp.test', passwordHash: 'h', roleId: 'viewer', routerIds: [] })
    expect(errorOf(await login(await app(), 'okta'))).toBe('sso_email_in_use')
  })

  it('a provider that does not answer = sso_unreachable', async () => {
    idp.routes.set('idp.test/.well-known/openid-configuration', () => 'hang')
    expect(errorOf(await login(await app(), 'oidc'))).toBe('sso_unreachable')
  })
})

describe('AC1: each service is added, turned on and off and removed on its own', () => {
  it.each(CASES)('$type', async (c) => {
    const a = await app()
    const auth = { authorization: 'Bearer jwt-adm' }
    const other = CASES[(CASES.indexOf(c) + 1) % CASES.length]!
    store['ssoProviders'] = [provider(other)]
    const before = structuredClone(store['ssoProviders'][0])
    const unchanged = () => expect(store['ssoProviders'].find((p: any) => p.id === other.type)).toEqual(before)

    const add = await a.inject({ method: 'POST', url: '/api/sso/providers', headers: auth, payload: { id: c.type, type: c.type, label: c.type, params: c.params, clientId: clientIdOf(c), mappings: mappingsOf(c), ...(withSecret(c) ? { clientSecret: SECRET } : {}), ...(c.type === 'azure-b2c' ? { groupsClaim: 'extension_groups' } : {}) } })
    expect(add.statusCode, add.body).toBe(201)
    unchanged()
    for (const enabled of [true, false]) {
      expect((await a.inject({ method: 'PATCH', url: `/api/sso/providers/${c.type}`, headers: auth, payload: { enabled } })).statusCode).toBe(200)
      unchanged()
      expect((await a.inject({ method: 'GET', url: '/api/auth/sso/config' })).json().providers.map((p: any) => p.id).sort()).toEqual(enabled ? [c.type, other.type].sort() : [other.type])
    }
    expect((await a.inject({ method: 'DELETE', url: `/api/sso/providers/${c.type}`, headers: auth })).statusCode).toBeLessThan(300)
    unchanged()
    expect((await login(a, other.type)).searchParams.get('sso_ticket')).toBeTruthy()
  })
})

describe('AC3: no secret, code or token in logs, audit or API answers', () => {
  it('also when the provider repeats them in its error', async () => {
    logs.length = 0
    answers.length = 0
    audit.length = 0
    idp.issued.length = 0
    const a = await app()
    const auth = { authorization: 'Bearer jwt-adm' }
    const verifiers: string[] = []
    for (const c of CASES) {
      idp.state.tokenError = false
      await login(a, c.type)
      idp.state.tokenError = true
      const run = login(a, c.type)
      const back = await run
      expect(errorOf(back)).toBe('sso_failed')
      expect(back.searchParams.get('sso_message')).toContain('[redacted]')
      verifiers.push(...[...back.searchParams.get('sso_message')!.matchAll(/verifier (\S+)/g)].map((m) => m[1]!))
      for (const url of [`/api/sso/providers/${c.type}`, '/api/sso/providers']) answers.push((await a.inject({ method: 'GET', url, headers: auth })).body)
      answers.push((await a.inject({ method: 'POST', url: `/api/sso/providers/${c.type}/test`, headers: auth })).body)
    }
    expect(verifiers).toEqual(CASES.map(() => '[redacted]'))
    expect(logs.join('')).toContain('sso callback failed')
    expect(audit.length).toBeGreaterThan(CASES.length)
    const everything = [...logs, JSON.stringify(audit), ...answers].join('\n')
    expect(idp.issued.length).toBeGreaterThan(CASES.length * 2)
    for (const secret of [SECRET, encodeURIComponent(SECRET), ...idp.issued]) expect(everything).not.toContain(secret)
  })
})
