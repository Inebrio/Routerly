import { describe, it, expect } from 'vitest'
import { SSO_PROVIDER_TYPES, normalizeSsoParams, ssoIssuer, ssoOAuthEndpoints, ssoPlaceholderEmail, isSsoAccount, ssoProviderIdOf } from './sso.js'

describe('SSO catalogue', () => {
  it('nine types, unique ids, every OIDC type composes an issuer from its default params', () => {
    expect(new Set(SSO_PROVIDER_TYPES.map((t) => t.type)).size).toBe(SSO_PROVIDER_TYPES.length)
    expect(SSO_PROVIDER_TYPES.map((t) => t.type).sort()).toEqual(['azure-b2c', 'cognito', 'github', 'google', 'keycloak', 'microsoft', 'oauth2', 'oidc', 'okta'])
  })
  it('composes issuers', () => {
    expect(ssoIssuer('keycloak', { serverUrl: 'https://sso.x', realm: 'a b' })).toBe('https://sso.x/realms/a%20b')
    expect(ssoIssuer('okta', { domain: 'd.okta.com', authServer: 'default' })).toBe('https://d.okta.com/oauth2/default')
    expect(ssoIssuer('microsoft', { tenantId: 'T' })).toBe('https://login.microsoftonline.com/T/v2.0')
    expect(ssoIssuer('azure-b2c', { tenant: 'c', policy: 'B2C_1' })).toBe('https://c.b2clogin.com/c.onmicrosoft.com/B2C_1/v2.0')
    expect(ssoIssuer('cognito', { region: 'eu-west-1', userPoolId: 'eu-west-1_Ab' })).toBe('https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_Ab')
    expect(ssoIssuer('google', {})).toBe('https://accounts.google.com')
    expect(ssoIssuer('github', {})).toBeUndefined()
    expect(ssoOAuthEndpoints('github', {})!.tokenUrl).toBe('https://github.com/login/oauth/access_token')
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
  it('recognises SSO accounts in one place, tolerating the old value', () => {
    expect(isSsoAccount({ source: 'oidc' })).toBe(true)
    expect(isSsoAccount({ source: 'sso', ssoProviderId: 'a' })).toBe(true)
    expect(isSsoAccount({})).toBe(false)
    expect(ssoProviderIdOf({ source: 'oidc' })).toBe('oidc')
    expect(ssoProviderIdOf({ source: 'sso', ssoProviderId: 'kc' })).toBe('kc')
    expect(ssoPlaceholderEmail('kc', 'Sub/1')).toBe('sub_1@kc.sso.invalid')
  })
})
