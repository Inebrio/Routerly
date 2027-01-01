import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SsoProvider } from '@routerly/shared'
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, '') }))
import { completeAuth, SsoRefusal, type Identity } from './identity.js'
import type { OidcService } from './services/base.js'
import { SSO_SERVICES } from './services/index.js'
import { oauth2Fields } from './services/oauth2.js'
import { discover, exchangeCode, verifyIdToken } from './oidc.js'
import { oauthExchange, oauthFetch, oauthGetAll } from './oauth2.js'

const oidcIdentity = (s: SsoProvider, claims: Record<string, unknown>) => (SSO_SERVICES[s.type] as OidcService).identity(s, claims)

const p = (type: string, params: Record<string, string>, over: Partial<SsoProvider> = {}) => ({ id: type, label: type, type, enabled: true, params, clientId: 'c', mappings: [], ...over }) as SsoProvider
afterEach(() => vi.unstubAllGlobals())

describe('Google Workspace', () => {
  const g = p('google', { allowedDomains: 'corp.test, other.test' })
  it('the hd domain is the group; a personal account (no hd) or a foreign domain is refused before mapping', () => {
    expect(oidcIdentity(g, { sub: '1', email: 'a@corp.test', hd: 'Corp.Test' })).toEqual({ externalId: '1', email: 'a@corp.test', groups: ['corp.test'] })
    for (const claims of [{ sub: '1', email: 'me@gmail.com' }, { sub: '1', hd: 'evil.test' }]) {
      try { oidcIdentity(g, claims); expect.unreachable() } catch (e) { expect(e).toBeInstanceOf(SsoRefusal); expect((e as SsoRefusal).code).toBe('sso_domain_not_allowed'); expect((e as SsoRefusal).body.params).toEqual(claims.hd ? { domain: 'evil.test' } : {}); expect((e as SsoRefusal).body.reason).toBe(claims.hd ? 'sso_domain_rejected' : undefined) }
    }
  })
})

describe('Microsoft Entra ID', () => {
  const tid = '11111111-2222-3333-4444-555555555555'
  const m = p('microsoft', { tenantId: tid })
  const claims = { sub: 's', oid: 'o-1', tid: tid.toUpperCase() }
  it('identity is oid, groups from the claim', async () => {
    expect(await oidcIdentity(m, { ...claims, groups: ['g1', 'g2'] })).toEqual({ externalId: 'o-1', groups: ['g1', 'g2'] })
  })
  it('another tenant or a missing oid is refused', async () => {
    for (const [bad, body] of [
      [{ ...claims, tid: 'other' }, { error: 'sso_failed', reason: 'sso_tenant_mismatch' }],
      [{ sub: 's', tid }, { error: 'sso_failed', reason: 'sso_claim_missing', params: { claim: 'oid' } }],
    ] as const) await expect(Promise.resolve().then(() => oidcIdentity(m, bad))).rejects.toMatchObject({ code: 'sso_failed', body })
  })
  it('overage without a Graph answer is a refusal that says what to add, never a default role', async () => {
    for (const over of [{ _claim_names: { groups: 'src1' } }, { hasgroups: true }]) {
      await expect(Promise.resolve().then(() => oidcIdentity(m, { ...claims, ...over }))).rejects.toMatchObject({ code: 'sso_groups_overage', message: expect.stringContaining('GroupMember.Read.All'), body: { reason: 'sso_groups_overage_no_token' } })
    }
  })
})

describe('email and groups of the other OIDC types', () => {
  it('Cognito reads cognito:groups; an unverified or malformed email is ignored; custom claim', () => {
    expect(oidcIdentity(p('cognito', { region: 'eu-west-1', userPoolId: 'eu-west-1_Abc' }), { sub: 's', 'cognito:groups': ['admins'], email: 'a@b.test' })).toEqual({ externalId: 's', email: 'a@b.test', groups: ['admins'] })
    expect((oidcIdentity(p('oidc', { issuer: 'https://i' }), { sub: 's', email: 'a@b.test', email_verified: false, groups: [] }) as Identity).email).toBeUndefined()
    expect((oidcIdentity(p('oidc', { issuer: 'https://i' }), { sub: 's', email: 'not-an-email' }) as Identity).email).toBeUndefined()
    expect((oidcIdentity(p('azure-b2c', { tenant: 't', policy: 'B2C_1' }, { groupsClaim: 'extension_groups' }), { sub: 's', extension_groups: 'a' }) as Identity).groups).toEqual(['a'])
    expect((oidcIdentity(p('azure-b2c', { tenant: 't', policy: 'B2C_1' }), { sub: 's' }) as Identity).groups).toEqual([])
  })
})

describe('generic OAuth 2.0 userinfo', () => {
  const o = p('oauth2', { idField: 'data.id', emailField: 'email', groupsField: 'grp' })
  it('dotted paths, numeric ids, single string group', () => {
    expect(oauth2Fields(o, { data: { id: 7 }, email: 'a@b.test', grp: 'x' })).toEqual({ externalId: '7', email: 'a@b.test', groups: ['x'] })
    expect(() => oauth2Fields(o, { email: 'a@b.test' })).toThrow(/no "data.id" field/)
    try { oauth2Fields(o, {}); expect.unreachable() } catch (e) { expect((e as SsoRefusal).body).toMatchObject({ error: 'sso_failed', reason: 'sso_userinfo_field_missing', params: { field: 'data.id' } }) }
  })
})

describe('GitHub', () => {
  const gh = p('github', {}, { clientSecret: 'enc:s' })
  const json = (body: unknown, link?: string) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...(link ? { link } : {}) } })
  function stub(over: Record<string, () => Response> = {}) {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      const u = new URL(url)
      const key = u.origin + u.pathname + (u.searchParams.get('page') ? `?page=${u.searchParams.get('page')}` : '')
      if (over[key]) return over[key]!()
      const table: Record<string, () => Response> = {
        'https://github.com/login/oauth/access_token': () => json({ access_token: 'tok' }),
        'https://api.github.com/user': () => json({ id: 9001, login: 'octo' }),
        'https://api.github.com/user/emails': () => json([{ email: 'x@users.noreply.github.com', primary: false, verified: true }, { email: 'octo@corp.test', primary: true, verified: true }]),
        'https://api.github.com/user/orgs': () => json([{ login: 'acme' }]),
        'https://api.github.com/user/teams': () => json([{ slug: 'core', organization: { login: 'acme' } }]),
      }
      return table[key]!()
    }))
    return calls
  }
  const run = () => completeAuth(gh, { redirectUri: 'http://r/cb', code: 'c', verifier: 'v', nonce: 'n' })
  it('id = numeric id, email = primary verified, groups = org and org/team', async () => {
    stub()
    expect(await run()).toEqual({ externalId: '9001', email: 'octo@corp.test', groups: ['acme', 'acme/core'] })
  })
  it('follows the Link header of the team pages', async () => {
    stub({
      'https://api.github.com/user/teams': () => json([{ slug: 'a', organization: { login: 'acme' } }], '<https://api.github.com/user/teams?page=2>; rel="next"'),
      'https://api.github.com/user/teams?page=2': () => json([{ slug: 'b', organization: { login: 'acme' } }]),
    })
    expect((await run()).groups).toEqual(['acme', 'acme/a', 'acme/b'])
  })
  it('no verified primary email = refused; an error in the body of an HTTP 200 token answer = error', async () => {
    stub({ 'https://api.github.com/user/emails': () => json([{ email: 'a@b.test', primary: true, verified: false }]) })
    await expect(run()).rejects.toMatchObject({ message: expect.stringContaining('verified email'), body: { reason: 'sso_github_no_email' } })
    stub({ 'https://api.github.com/user': () => json({ login: 'octo' }) })
    await expect(run()).rejects.toMatchObject({ body: { error: 'sso_failed', reason: 'sso_userinfo_field_missing', params: { field: 'id' } } })
    stub({ 'https://api.github.com/user/emails': () => json([{ email: 'a@b.test', primary: true, verified: false }]) })
    stub({ 'https://github.com/login/oauth/access_token': () => json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }) })
    await expect(run()).rejects.toThrow(/incorrect or expired/)
  })
  it('hides a secret the provider repeats, and keeps code, variant and status', async () => {
    stub({ 'https://github.com/login/oauth/access_token': () => new Response(JSON.stringify({ error_description: 'bad secret hunter2-secret' }), { status: 401 }) })
    await expect(completeAuth(p('github', {}, { clientSecret: 'enc:hunter2-secret' }), { redirectUri: 'http://r/cb', code: 'c', verifier: 'v', nonce: 'n' })).rejects.toMatchObject({ body: { error: 'sso_failed', reason: 'sso_idp_http_detail', params: { path: '/login/oauth/access_token', status: 401, detail: expect.stringContaining('[redacted]') } } })
  })
})

describe('every refusal of the provider or of what it answers has a variant of the catalog', () => {
  const json = (body: unknown, status = 200) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  const answers = (...list: Array<() => Response>) => vi.stubGlobal('fetch', vi.fn(async () => list.shift()!()))
  const meta = { issuer: 'https://idp.test', authorization_endpoint: 'https://idp.test/a', token_endpoint: 'https://idp.test/token', jwks_uri: 'https://idp.test/jwks' }
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const fails = (run: () => Promise<unknown>, body: object) => expect(run()).rejects.toMatchObject({ body })
  const verify = (token: string) => verifyIdToken(meta, token, { clientId: 'c', nonce: 'n' })

  it('discovery document', async () => {
    answers(json({ ...meta, jwks_uri: undefined }))
    await fails(() => discover('https://idp.test'), { error: 'sso_failed', reason: 'sso_discovery_incomplete', params: { field: 'jwks_uri' } })
    answers(json({ ...meta, issuer: 'https://other.test' }))
    await fails(() => discover('https://idp.test'), { error: 'sso_failed', reason: 'sso_issuer_mismatch' })
    answers(json('<html>', 200))
    await fails(() => discover('https://idp.test'), { reason: 'sso_idp_not_json', params: { path: '/.well-known/openid-configuration' } })
    answers(json({}, 500))
    await fails(() => discover('https://idp.test'), { reason: 'sso_idp_http', params: { status: 500 } })
  })

  it('no answer: the host and the cause, or the seconds waited', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }))
    await fails(() => discover('https://idp.test'), { error: 'sso_unreachable', reason: 'sso_idp_unreachable_host', params: { host: 'idp.test', cause: 'ENOTFOUND' } })
    await fails(() => oauthFetch('https://idp.test/token'), { error: 'sso_unreachable', reason: 'sso_idp_unreachable_host' })
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }) }))
    await fails(() => oauthFetch('https://idp.test/token'), { reason: 'sso_idp_timeout', params: { host: 'idp.test', seconds: 5 }, message: 'Identity provider unreachable (idp.test): no answer in 5 s' })
  })

  it('tokens and pages', async () => {
    answers(json({}))
    await fails(() => exchangeCode(meta, { clientId: 'c', redirectUri: 'r', code: 'c', verifier: 'v' }), { reason: 'sso_token_missing', params: { token: 'id_token' } })
    answers(json({}))
    await fails(() => oauthExchange({ authorizationUrl: '', tokenUrl: 'https://idp.test/token', userinfoUrl: '' }, { clientId: 'c', redirectUri: 'r', code: 'c', verifier: 'v' }), { reason: 'sso_token_missing', params: { token: 'access_token' } })
    answers(() => new Response('[]', { headers: { link: '<https://evil.test/x>; rel="next"' } }))
    await fails(() => oauthGetAll('https://idp.test/list', 't'), { reason: 'sso_next_page_foreign' })
  })

  it('ID token', async () => {
    await fails(() => verify('x'), { reason: 'sso_id_token_malformed' })
    await fails(() => verify(`${b64({ alg: 'HS256' })}.${b64({})}.s`), { reason: 'sso_id_token_algorithm', params: { alg: 'HS256' } })
    answers(json({ keys: [] }))
    await fails(() => verify(`${b64({ alg: 'RS256' })}.${b64({})}.s`), { reason: 'sso_id_token_signature' })
  })
})
