import { oidcService } from './base.js'

/** Keycloak realm (https://www.keycloak.org/securing-apps/oidc-layers). */
export const keycloak = oidcService({
  type: 'keycloak',
  issuer: (p) => `${p['serverUrl']}/realms/${encodeURIComponent(p['realm'] ?? '')}`,
})
