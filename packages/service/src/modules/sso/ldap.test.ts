/** ROUT-825: LDAP sign-in against a mocked `ldapts` (the real directory is exercised by sso.ldap.test.ts). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : []))),
  writeConfig: vi.fn(async (k: string, v: unknown) => { store[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const cur = structuredClone(store[k] ?? (k === 'settings' ? {} : [])); const next = await fn(cur); store[k] = next; return next }),
}))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn((id: string) => `jwt-${id}`), verifyToken: vi.fn(() => null), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, ''), loadCredentialKey: async () => {} }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

const ldap = vi.hoisted(() => ({
  created: [] as any[], binds: [] as Array<[string, string]>, searches: [] as Array<[string, any]>,
  bind: (_dn: string, _pw: string): void => {}, search: (_base: string, _o: any): any[] => [], startTLS: (): void => {}, dropped: false,
}))
vi.mock('ldapts', async (original) => ({
  ...(await original<typeof import('ldapts')>()),
  Client: class {
    constructor(o: any) { ldap.created.push(o) }
    get isConnected() { return !ldap.dropped }
    startTLS = async () => ldap.startTLS()
    bind = async (dn: string, pw: string) => { ldap.binds.push([dn, pw]); ldap.bind(dn, pw) }
    search = async (base: string, o: any) => { ldap.searches.push([base, o]); return { searchEntries: ldap.search(base, o), searchReferences: [] } }
    unbind = async () => {}
  },
}))

import { InvalidCredentialsError, NoSuchObjectError } from 'ldapts'
import { logAudit } from '../audit/logger.js'
import { API_ERROR_MESSAGES, normalizeSsoParams, SSO_TEST_MESSAGES } from '@routerly/shared'
import { ssoRoutes, resetRateLimit } from './routes.js'
import { escapeFilter, firstRdnValue, guidString } from './services/ldap.js'

const ENTRY = { dn: 'uid=ann,ou=people,dc=x', entryUUID: 'u-1', mail: 'ann@x.test', memberOf: ['cn=Eng,ou=groups,dc=x', 'cn=Ops,ou=groups,dc=x'] }
const mappings = [{ group: 'eng', roleId: 'viewer', routerIds: ['support'] }, { group: 'ops', roleId: 'admin', routerIds: ['research'] }]
const params = (over: Record<string, string> = {}, type = 'ldap') => normalizeSsoParams(type as 'ldap', { serverUrl: 'ldap://dir.test', baseDn: 'dc=x', ...over }).params
const provider = (over: Record<string, unknown> = {}) => ({ id: 'dir', label: 'Directory', type: 'ldap', enabled: true, params: params(), clientId: 'cn=svc,dc=x', clientSecret: 'enc:bind-secret', mappings, ...over })
const admin = { id: 'adm', email: 'adm@x.test', passwordHash: 'h', roleId: 'admin', routerIds: [] }

beforeEach(() => {
  logs.length = 0
  resetRateLimit()
  vi.mocked(logAudit).mockClear()
  Object.assign(ldap, { created: [], binds: [], searches: [], bind: () => {}, search: () => [ENTRY], startTLS: () => {}, dropped: false })
  for (const k of Object.keys(store)) delete store[k]
  Object.assign(store, { users: [admin], routers: [{ id: 'support', name: 's', tokens: [] }, { id: 'research', name: 'r', tokens: [] }], settings: {}, ssoProviders: [provider()] })
})

const logs: string[] = []
async function app() {
  const a = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { logs.push(line) } } } })
  a.addHook('onRequest', async (req) => { (req as any).dashUser = { id: 'adm', email: 'adm@x.test', permissions: ['settings:read', 'settings:write'] } })
  await a.register(ssoRoutes)
  return a
}
const login = async (payload: object = { provider: 'dir', username: 'ann', password: 'user-secret' }) => (await app()).inject({ method: 'POST', url: '/api/auth/sso/login', payload })

describe('helpers', () => {
  it('escapes filter values (RFC 4515)', () => expect(escapeFilter('*)(uid=*\\\0')).toBe('\\2a\\29\\28uid=\\2a\\5c\\00'))
  it('reads the first RDN of a DN', () => {
    expect(firstRdnValue('cn=Admins\\, EU,ou=g,dc=x')).toBe('Admins, EU')
    expect(firstRdnValue('CN=Sm\\C3\\B8re,ou=g')).toBe('Smøre')
    expect(firstRdnValue('cn=Qualità,ou=g')).toBe('Qualità')
    expect(firstRdnValue('plain')).toBe('plain')
  })
  it('formats objectGUID in Microsoft order', () => expect(guidString(Buffer.from('00112233445566778899aabbccddeeff', 'hex'))).toBe('33221100-5544-7766-8899-aabbccddeeff'))
})

describe('params', () => {
  const paths = (over: Record<string, string>) => normalizeSsoParams('ldap', { serverUrl: 'ldap://dir.test', baseDn: 'dc=x', ...over }).issues.map((i) => i.path)
  it('fills the defaults of LDAP and Active Directory', () => {
    expect(params()).toMatchObject({ userFilter: '(uid={username})', idField: 'entryUUID', emailField: 'mail', security: 'starttls' })
    expect(params({}, 'active-directory')).toMatchObject({ userFilter: '(sAMAccountName={username})', idField: 'objectGUID' })
  })
  it('refuses bad values', () => {
    expect(paths({ serverUrl: 'https://dir.test' })).toEqual(['params.serverUrl'])
    expect(paths({ serverUrl: 'ldap://u:p@dir.test' })).toEqual(['params.serverUrl'])
    expect(paths({ userFilter: '(uid=ann)' })).toEqual(['params.userFilter'])
    expect(paths({ groupFilter: '(cn=x)' })).toEqual(['params.groupFilter'])
    expect(paths({ userFilter: '(uid={username})(mail=x)' })).toEqual(['params.userFilter'])
    expect(paths({ groupFilter: '(|(member={dn})(uniqueMember={dn})' })).toEqual(['params.groupFilter'])
    expect(paths({ security: 'tls' })).toEqual(['params.security'])
    expect(paths({ caCertificate: 'nope' })).toEqual(['params.caCertificate'])
    expect(paths({ emailField: 'a'.repeat(501) })).toEqual(['params.emailField'])
  })
  it('keeps a long PEM certificate', () => expect(paths({ caCertificate: `-----BEGIN CERTIFICATE-----\n${'A'.repeat(3000)}\n-----END CERTIFICATE-----` })).toEqual([]))
})

describe('POST /api/auth/sso/login', () => {
  it('signs in with role of the first rule and routers of all matching rules', async () => {
    const res = await login()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ token: expect.stringMatching(/^jwt-/), refreshToken: 'raw', user: { email: 'ann@x.test', role: 'viewer', source: 'sso', ssoProviderLabel: 'Directory' } })
    expect(store.users[1]).toMatchObject({ ssoProviderId: 'dir', externalId: 'u-1', routerIds: ['support', 'research'] })
    expect(ldap.binds).toEqual([['cn=svc,dc=x', 'bind-secret'], [ENTRY.dn, 'user-secret']])
    expect(ldap.created[0].tlsOptions).toBeUndefined()
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain('secret')
  })

  it('escapes the user name in the filter', async () => {
    await login({ provider: 'dir', username: '*)(uid=*', password: 'x' })
    expect(ldap.searches[0]![1].filter).toBe('(uid=\\2a\\29\\28uid=\\2a)')
  })

  it.each([{}, { provider: 'dir', username: 'ann', password: '' }, { provider: 'dir', username: '  ', password: 'x' }])('400 without connecting: %j', async (body) => {
    const res = await login(body)
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('validation_failed')
    expect(ldap.created).toEqual([])
  })

  it('404 for a system that is unknown, off or not a password one', async () => {
    store.ssoProviders = [provider({ enabled: false }), { id: 'kc', label: 'k', type: 'oidc', enabled: true, params: {}, clientId: 'c', mappings: [] }]
    for (const id of ['dir', 'kc', 'nope']) expect((await login({ provider: id, username: 'a', password: 'b' })).json().error).toBe('sso_disabled')
  })

  it('a directory system has no redirect start', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/auth/sso/start?return=/dashboard/login&provider=dir' })
    expect(res.statusCode).toBe(400)
  })

  it('unknown user, ambiguous user and wrong password answer the same 401', async () => {
    const bodies = []
    for (const found of [[], [ENTRY, ENTRY]]) { ldap.search = () => found; bodies.push((await login()).json()) }
    ldap.search = () => [ENTRY]
    ldap.bind = (dn) => { if (dn === ENTRY.dn) throw new InvalidCredentialsError() }
    const res = await login()
    expect(res.statusCode).toBe(401)
    expect(bodies).toEqual([res.json(), res.json()])
    expect(res.json()).toEqual({ error: 'sso_invalid_credentials', message: 'Wrong user name or password.', params: {} })
  })

  // The password is hidden from the error, and it may be a word of the code or of the catalog sentence.
  it.each(['invalid', 'credentials', 'password', 'sso_'])('a wrong password "%s" leaves code, status and sentence as they are', async (password) => {
    ldap.bind = (dn) => { if (dn === ENTRY.dn) throw new InvalidCredentialsError() }
    const res = await login({ provider: 'dir', username: 'ann', password })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'sso_invalid_credentials', message: 'Wrong user name or password.', params: {} })
  })

  it.each<[string, () => void, number, string]>([
    ['no connection', () => { ldap.bind = () => { throw new Error('connect ECONNREFUSED') } }, 502, 'sso_unreachable'],
    ['STARTTLS failure', () => { ldap.startTLS = () => { throw new Error('self-signed certificate') } }, 502, 'sso_unreachable'],
    ['connection dropped after STARTTLS', () => { ldap.dropped = true }, 502, 'sso_unreachable'],
    ['bind account refused', () => { ldap.bind = () => { throw new InvalidCredentialsError() } }, 502, 'sso_failed'],
    ['base DN missing', () => { ldap.search = () => { throw new NoSuchObjectError() } }, 502, 'sso_failed'],
    ['entry without the id attribute', () => { ldap.search = () => [{ dn: ENTRY.dn }] }, 403, 'sso_failed'],
    ['no mapped group', () => { ldap.search = () => [{ ...ENTRY, memberOf: [] }] }, 403, 'sso_no_group'],
  ])('%s', async (_name, arrange, status, code) => {
    arrange()
    const res = await login()
    expect([res.statusCode, res.json().error]).toEqual([status, code])
    expect(store.users).toHaveLength(1)
  })

  it.each<[string, () => void]>([
    ['connection refused', () => { ldap.bind = () => { throw new Error('connect ECONNREFUSED 127.0.0.1:389') } }],
    ['TLS failure', () => { ldap.startTLS = () => { throw new Error('self-signed certificate') } }],
    ['no error message', () => { ldap.bind = () => { throw Object.assign(new AggregateError([]), { code: 'connect ECONNREFUSED' }) } }],
  ])('unreachable directory: the login says only that, the log and «Test connection» say the cause: %s', async (_name, arrange) => {
    arrange()
    const res = await login()
    expect(res.json()).toEqual({ error: 'sso_unreachable', message: API_ERROR_MESSAGES.sso_unreachable, params: {} })
    expect(logs.join('')).toMatch(/Directory unreachable: (connect ECONNREFUSED|self-signed certificate)/)
    expect(logs.join('')).not.toContain('secret')
    const test = (await (await app()).inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()
    expect(test).toMatchObject({ ok: false, error: 'sso_unreachable', reason: 'sso_directory_unreachable', params: { cause: expect.stringMatching(/ECONNREFUSED|self-signed/) } })
    expect(store.ssoProviders[0].lastTest).toEqual(test)
  })

  it.each<[string, () => void]>([
    ['sso_directory_starttls', () => { ldap.startTLS = () => { throw new InvalidCredentialsError() } }],
    ['sso_directory_bind', () => { ldap.bind = () => { throw new InvalidCredentialsError() } }],
    ['sso_directory_user_search', () => { ldap.search = () => { throw new NoSuchObjectError() } }],
    ['sso_directory_group_search', () => {
      store.ssoProviders = [provider({ params: params({ groupBaseDn: 'ou=groups,dc=x' }) })]
      ldap.search = (base) => { if (base === 'dc=x') return [ENTRY]; throw new NoSuchObjectError() }
    }],
  ])('a step the directory refuses has its own sentence: %s', async (reason, arrange) => {
    arrange()
    const body = (await login()).json()
    expect(body).toMatchObject({ error: 'sso_failed', reason, params: { detail: expect.any(String) } })
  })

  it.each([
    ['sso_directory_base_dn', {}, 'dc=x'],
    ['sso_directory_group_base_dn', { groupBaseDn: 'ou=groups,dc=x' }, 'ou=groups,dc=x'],
  ])('%s: a base that cannot be read is named by «Test connection»', async (reason, over, refused) => {
    store.ssoProviders = [provider({ params: params(over) })]
    ldap.search = (base) => { if (base === refused) throw new NoSuchObjectError(); return [] }
    const test = (await (await app()).inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()
    expect(test).toMatchObject({ ok: false, error: 'sso_failed', reason })
  })

  it.each([
    [{}, 'sso_test_directory'],
    [{ groupBaseDn: 'ou=groups,dc=x' }, 'sso_test_directory_groups'],
  ])('a successful test says what it proved with a code: %j', async (over, reason) => {
    store.ssoProviders = [provider({ params: params(over) })]
    const test = (await (await app()).inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()
    expect(test).toMatchObject({ ok: true, reason, params: {}, message: SSO_TEST_MESSAGES[reason as keyof typeof SSO_TEST_MESSAGES] })
    expect(store.ssoProviders[0].lastTest).toEqual(test)
  })

  it.each([
    ['userFilter', '(uid={username})(mail=x)', {}],
    ['userFilter', '(&(objectClass=person)(uid={username})))', {}],
    ['groupFilter', '(member={dn})(x=y)', { groupBaseDn: 'ou=groups,dc=x' }],
  ])('a broken %s saved before the check is a configuration error, before connecting: %s', async (key, value, over) => {
    store.ssoProviders = [provider({ params: { ...params(over), [key]: value } })]
    const res = await login()
    expect([res.statusCode, res.json().error]).toEqual([502, 'sso_failed'])
    expect(res.json().message).toMatch(/^Directory configuration: the (user|group) filter is not a valid LDAP filter/)
    expect(res.json().reason).toBe(key === 'userFilter' ? 'sso_directory_user_filter' : 'sso_directory_group_filter')
    expect(res.body).not.toContain('ann')
    expect(ldap.created).toEqual([])
    const test = (await (await app()).inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()
    expect(test).toMatchObject({ ok: false, message: expect.stringMatching(/LDAP filter/) })
  })

  it('an entry without the id attribute, and a test without the bind password, have their own sentence', async () => {
    ldap.search = () => [{ dn: ENTRY.dn }]
    expect((await login()).json()).toMatchObject({ error: 'sso_failed', reason: 'sso_attribute_missing', params: { attribute: 'entryUUID' } })
    store.ssoProviders = [provider({ clientSecret: undefined })]
    const test = (await (await app()).inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()
    expect(test).toMatchObject({ ok: false, error: 'sso_failed', reason: 'sso_bind_password_missing' })
  })

  it('never binds in plain text once the STARTTLS connection is gone', async () => {
    ldap.dropped = true
    await login()
    expect(ldap.binds).toEqual([])
  })

  it('removed from every group: the account is suspended at the next login', async () => {
    await login()
    ldap.search = () => [{ ...ENTRY, memberOf: [] }]
    expect((await login()).statusCode).toBe(403)
    expect(store.users[1].suspendedAt).toBeTruthy()
  })

  it('group search: escaped DN, service account, and a failure never suspends', async () => {
    store.ssoProviders = [provider({ params: params({ groupBaseDn: 'ou=groups,dc=x' }) })]
    const entry = { ...ENTRY, dn: 'cn=ann (it),dc=x' }
    ldap.search = (base) => (base === 'dc=x' ? [entry] : [{ dn: 'cn=ops,ou=groups,dc=x', cn: 'ops' }])
    expect((await login()).statusCode).toBe(200)
    expect(ldap.searches[1]![1].filter).toBe('(|(member=cn=ann \\28it\\29,dc=x)(uniqueMember=cn=ann \\28it\\29,dc=x))')
    expect(ldap.binds.at(-1)).toEqual(['cn=svc,dc=x', 'bind-secret'])
    expect(store.users[1].roleId).toBe('admin')
    ldap.search = (base) => { if (base !== 'dc=x') throw new NoSuchObjectError(); return [entry] }
    expect((await login()).json().error).toBe('sso_failed')
    expect(store.users[1].suspendedAt).toBeUndefined()
  })

  it('Active Directory: the binary objectGUID becomes the account id', async () => {
    store.ssoProviders = [provider({ type: 'active-directory', params: params({}, 'active-directory') })]
    ldap.search = () => [{ ...ENTRY, objectGUID: Buffer.from('00112233445566778899aabbccddeeff', 'hex') }]
    expect((await login()).statusCode).toBe(200)
    expect(store.users[1].externalId).toBe('33221100-5544-7766-8899-aabbccddeeff')
    expect(ldap.searches[0]![1].explicitBufferAttributes).toEqual(['objectGUID'])
  })

  it('ldaps:// uses TLS from the start and no STARTTLS', async () => {
    store.ssoProviders = [provider({ params: params({ serverUrl: 'ldaps://dir.test' }) })]
    ldap.startTLS = () => { throw new Error('not expected') }
    expect((await login()).statusCode).toBe(200)
    expect(ldap.created[0].tlsOptions).toMatchObject({ servername: 'dir.test' })
  })

  it('a directory echoing the passwords leaks neither', async () => {
    ldap.bind = (dn) => { if (dn === ENTRY.dn) throw new Error('bad user-secret bind-secret') }
    const res = await login()
    expect(res.body).not.toContain('secret')
  })

  it('429 after 30 attempts a minute', async () => {
    const a = await app()
    let last
    for (let i = 0; i < 31; i++) last = await a.inject({ method: 'POST', url: '/api/auth/sso/login', payload: {} })
    expect(last!.statusCode).toBe(429)
    expect(last!.headers['retry-after']).toBeTruthy()
  })
})

describe('admin API', () => {
  it('stores the bind password encrypted and never returns it; scopes are refused', async () => {
    const a = await app()
    const body = { id: 'd2', type: 'ldap', label: 'D2', clientId: 'cn=svc,dc=x', clientSecret: 'bind-secret', params: { serverUrl: 'ldap://dir.test', baseDn: 'dc=x' } }
    const res = await a.inject({ method: 'POST', url: '/api/sso/providers', payload: body })
    expect(res.statusCode).toBe(201)
    expect(res.body).not.toContain('bind-secret')
    expect(res.json()).toMatchObject({ clientSecretSet: true, enabled: false })
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers', payload: { ...body, id: 'd3', scopes: 'openid' } })).statusCode).toBe(422)
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/d2', payload: { scopes: 'openid' } })).statusCode).toBe(422)
    // The password is typed in the command line: the device flow is never needed (ROUT-827).
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers', payload: { ...body, id: 'd4', deviceLogin: true } })).json().fields).toEqual([{ path: 'deviceLogin', message: expect.stringContaining('not used by LDAP') }])
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/d2', payload: { deviceLogin: true } })).statusCode).toBe(422)
    expect((await a.inject({ method: 'PATCH', url: '/api/sso/providers/d2', payload: { deviceLogin: false } })).statusCode).toBe(200)
  })

  it('test of a saved system, and any param change forgets it', async () => {
    const a = await app()
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers/dir/test' })).json()).toMatchObject({ ok: true, message: expect.stringContaining('base DN read') })
    expect(store.ssoProviders[0].lastTest.ok).toBe(true)
    await a.inject({ method: 'PATCH', url: '/api/sso/providers/dir', payload: { params: { userFilter: '(cn={username})' } } })
    expect(store.ssoProviders[0].lastTest).toBeUndefined()
  })

  it('a draft test uses only the typed bind DN and password', async () => {
    const a = await app()
    const payload = { type: 'ldap', params: { serverUrl: 'ldap://evil.test', baseDn: 'dc=x' } }
    expect((await a.inject({ method: 'POST', url: '/api/sso/providers/test', payload })).statusCode).toBe(422)
    expect(ldap.created).toEqual([])
    const res = await a.inject({ method: 'POST', url: '/api/sso/providers/test', payload: { ...payload, clientId: 'cn=typed', clientSecret: 'typed' } })
    expect(res.json().ok).toBe(true)
    expect(ldap.binds).toEqual([['cn=typed', 'typed']])
  })
})
