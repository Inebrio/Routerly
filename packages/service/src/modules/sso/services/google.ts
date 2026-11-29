import { parseDomains } from '@routerly/shared'
import { oidcService, standardIdentity, SsoRefusal } from './base.js'

/** Google Workspace (https://developers.google.com/identity/openid-connect/openid-connect): the group is the `hd` domain. */
export const google = oidcService({
  type: 'google',
  issuer: () => 'https://accounts.google.com',
  // Google documents both forms of `iss`.
  extraIssuers: ['accounts.google.com'],
  ignoreCase: true,
  identity(p, claims) {
    const hd = typeof claims['hd'] === 'string' ? claims['hd'].toLowerCase() : ''
    if (!hd || !parseDomains(p.params['allowedDomains']).includes(hd)) throw new SsoRefusal('sso_domain_not_allowed', hd ? `The Google Workspace domain "${hd}" is not allowed` : 'Only Google Workspace accounts of the allowed domains can sign in (personal Google accounts cannot)')
    return { ...standardIdentity(p, claims), groups: [hd] }
  },
})
