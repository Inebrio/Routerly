import { describe, it, expect } from 'vitest'
import { SSO_PROVIDER_TYPES, normalizeSsoParams, ssoPlaceholderEmail, isSsoAccount, ssoProviderIdOf } from './sso.js'

describe('SSO catalogue', () => {
  it('every type, unique ids', () => {
    expect(new Set(SSO_PROVIDER_TYPES.map((t) => t.type)).size).toBe(SSO_PROVIDER_TYPES.length)
    expect(SSO_PROVIDER_TYPES.map((t) => t.type).sort()).toEqual(['active-directory', 'azure-b2c', 'cognito', 'github', 'google', 'keycloak', 'ldap', 'microsoft', 'oauth2', 'oidc', 'okta'])
  })
  it('validates: tenant must be a GUID, urls http(s), domains required for Google, defaults filled', () => {
    expect(normalizeSsoParams('microsoft', { tenantId: 'common' }).issues[0]!.path).toBe('params.tenantId')
    expect(normalizeSsoParams('microsoft', { tenantId: '11111111-2222-3333-4444-555555555555' }).issues).toEqual([])
    expect(normalizeSsoParams('keycloak', { serverUrl: 'ftp://x', realm: 'r' }).issues[0]!.path).toBe('params.serverUrl')
    expect(normalizeSsoParams('keycloak', { serverUrl: 'https://x/', realm: 'r' }).params['serverUrl']).toBe('https://x')
    expect(normalizeSsoParams('google', {}).issues[0]!.path).toBe('params.allowedDomains')
    expect(normalizeSsoParams('google', { allowedDomains: 'A.com; b.org' }).params['allowedDomains']).toBe('a.com, b.org')
    expect(normalizeSsoParams('google', { allowedDomains: 'nodot' }).issues).toHaveLength(1)
    expect(normalizeSsoParams('okta', { domain: 'd.okta.com' }).params['authServer']).toBe('default')
    expect(normalizeSsoParams('okta', { domain: 'bad host!' }).issues[0]!.path).toBe('params.domain')
    expect(normalizeSsoParams('cognito', { region: 'eu-west-1', userPoolId: 'nope' }).issues[0]!.path).toBe('params.userPoolId')
    expect(normalizeSsoParams('oauth2', { authorizationUrl: 'https://a', tokenUrl: 'https://t', userinfoUrl: 'https://u' }).params).toMatchObject({ idField: 'sub', emailField: 'email', nameField: 'name', groupsField: 'groups' })
    expect(normalizeSsoParams('github', { junk: 'x' }).params).toEqual({})
  })

  it('LDAP filters: one balanced filter with its placeholder, nothing after it', () => {
    const base = { serverUrl: 'ldaps://d', baseDn: 'dc=x' }
    const issue = (k: string, v: string) => normalizeSsoParams('ldap', { ...base, [k]: v }).issues.map((i) => i.path)
    for (const v of ['(uid={username})(mail=x)', '(&(objectClass=person)(uid={username})))', '(&(uid={username})(objectClass=person)', 'uid={username}', '(uid=x)'])
      expect(issue('userFilter', v), v).toEqual(['params.userFilter'])
    expect(issue('groupFilter', '(|(member={dn})(uniqueMember={dn})')).toEqual(['params.groupFilter'])
    expect(issue('userFilter', '(&(objectClass=person)(|(uid={username})(mail={username})))')).toEqual([])
    expect(issue('userFilter', '(&(cn=a \\28b\\29)(uid={username}))')).toEqual([])
  })
  it('recognises SSO accounts in one place, tolerating the old value', () => {
    expect(isSsoAccount({ source: 'oidc' })).toBe(true)
    expect(isSsoAccount({ source: 'sso', ssoProviderId: 'a' })).toBe(true)
    expect(isSsoAccount({})).toBe(false)
    expect(ssoProviderIdOf({ source: 'oidc' })).toBe('oidc')
    expect(ssoProviderIdOf({ source: 'sso', ssoProviderId: 'kc' })).toBe('kc')
    expect(ssoPlaceholderEmail('kc', 'Sub/1')).toBe('sub_1@kc.sso.invalid')
  })
})
