import { oidcService } from './base.js'

/**
 * Azure AD B2C user flow (https://learn.microsoft.com/azure/active-directory-b2c/openid-connect): the discovery
 * document names the tenant by GUID, so the ID token is checked against the document's issuer. Groups: custom claim.
 */
export const azureB2c = oidcService({
  type: 'azure-b2c',
  issuer: (p) => `https://${p['tenant']}.b2clogin.com/${p['tenant']}.onmicrosoft.com/${p['policy']}/v2.0`,
  checkIssuer: false,
})
