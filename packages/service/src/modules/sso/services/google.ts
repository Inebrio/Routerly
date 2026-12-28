import { parseDomains } from '@routerly/shared'
import { oidcService, standardIdentity, SsoRefusal } from './base.js'
import { apiError, plainError } from '../../../lib/api-error.js'

/** Google Workspace (https://developers.google.com/identity/openid-connect/openid-connect): the group is the `hd` domain. */
export const google = oidcService({
  type: 'google',
  issuer: () => 'https://accounts.google.com',
  // Google documents both forms of `iss`.
  extraIssuers: ['accounts.google.com'],
  ignoreCase: true,
  identity(p, claims) {
    const hd = typeof claims['hd'] === 'string' ? claims['hd'].toLowerCase() : ''
    if (!hd || !parseDomains(p.params['allowedDomains']).includes(hd)) throw new SsoRefusal(hd ? plainError('sso_domain_not_allowed', `The Google Workspace domain "${hd}" is not allowed`) : apiError('sso_domain_not_allowed'))
    return { ...standardIdentity(p, claims), groups: [hd] }
  },
})
