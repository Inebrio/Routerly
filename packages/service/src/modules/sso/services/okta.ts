import { oidcService } from './base.js'

/** Okta custom authorization server (https://developer.okta.com/docs/concepts/auth-servers/), `default` unless changed. */
export const okta = oidcService({
  type: 'okta',
  issuer: (p) => `https://${p['domain']}/oauth2/${p['authServer'] ?? 'default'}`,
})
