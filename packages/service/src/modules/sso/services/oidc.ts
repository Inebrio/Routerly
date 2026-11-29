import { oidcService } from './base.js'

/** Any OpenID Connect provider, from its issuer. */
export const genericOidc = oidcService({ type: 'oidc', issuer: (p) => p['issuer']! })
