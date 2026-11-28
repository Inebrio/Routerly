import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SsoProvider } from '@routerly/shared'
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, '') }))
import { oidcIdentity, oauth2Fields, completeAuth, SsoRefusal } from './identity.js'

const p = (type: string, params: Record<string, string>, over: Partial<SsoProvider> = {}) => ({ id: type, label: type, type, enabled: true, params, clientId: 'c', mappings: [], ...over }) as SsoProvider
afterEach(() => vi.unstubAllGlobals())

describe('Google Workspace', () => {
  const g = p('google', { allowedDomains: 'corp.test, other.test' })
  it('the hd domain is the group; a personal account (no hd) or a foreign domain is refused before mapping', () => {
    expect(oidcIdentity(g, { sub: '1', email: 'a@corp.test', hd: 'Corp.Test' })).toEqual({ externalId: '1', email: 'a@corp.test', groups: ['corp.test'] })
    for (const claims of [{ sub: '1', email: 'me@gmail.com' }, { sub: '1', hd: 'evil.test' }]) {
      try { oidcIdentity(g, claims); expect.unreachable() } catch (e) { expect(e).toBeInstanceOf(SsoRefusal); expect((e as SsoRefusal).code).toBe('sso_domain_not_allowed') }
    }
  })
})

describe('Microsoft Entra ID', () => {
  const m = p('microsoft', { tenantId: '11111111-2222-3333-4444-555555555555' })
  it('groups from the claim; overage is a refusal, never a default role', () => {
    expect(oidcIdentity(m, { sub: 's', groups: ['g1', 'g2'] }).groups).toEqual(['g1', 'g2'])
    for (const claims of [{ sub: 's', _claim_names: { groups: 'src1' } }, { sub: 's', hasgroups: true }]) {
      expect(() => oidcIdentity(m, claims)).toThrowError(expect.objectContaining({ code: 'sso_groups_overage' }))
    }
  })
})

describe('email and groups of the other OIDC types', () => {
  it('Cognito reads cognito:groups; an unverified or malformed email is ignored; custom claim', () => {
    expect(oidcIdentity(p('cognito', { region: 'eu-west-1', userPoolId: 'eu-west-1_Abc' }), { sub: 's', 'cognito:groups': ['admins'], email: 'a@b.test' })).toEqual({ externalId: 's', email: 'a@b.test', groups: ['admins'] })
    expect(oidcIdentity(p('oidc', { issuer: 'https://i' }), { sub: 's', email: 'a@b.test', email_verified: false, groups: [] }).email).toBeUndefined()
    expect(oidcIdentity(p('oidc', { issuer: 'https://i' }), { sub: 's', email: 'not-an-email' }).email).toBeUndefined()
    expect(oidcIdentity(p('azure-b2c', { tenant: 't', policy: 'B2C_1' }, { groupsClaim: 'extension_groups' }), { sub: 's', extension_groups: 'a' }).groups).toEqual(['a'])
    expect(oidcIdentity(p('azure-b2c', { tenant: 't', policy: 'B2C_1' }), { sub: 's' }).groups).toEqual([])
  })
})

describe('generic OAuth 2.0 userinfo', () => {
  const o = p('oauth2', { idField: 'data.id', emailField: 'email', groupsField: 'grp' })
  it('dotted paths, numeric ids, single string group', () => {
    expect(oauth2Fields(o, { data: { id: 7 }, email: 'a@b.test', grp: 'x' })).toEqual({ externalId: '7', email: 'a@b.test', groups: ['x'] })
    expect(() => oauth2Fields(o, { email: 'a@b.test' })).toThrow(/no "data.id" field/)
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
    await expect(run()).rejects.toThrow(/verified email/)
    stub({ 'https://github.com/login/oauth/access_token': () => json({ error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' }) })
    await expect(run()).rejects.toThrow(/incorrect or expired/)
  })
})
