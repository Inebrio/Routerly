import type { SsoTypeId } from '@routerly/shared'
import type { SsoService } from './base.js'
import { azureB2c } from './azure-b2c.js'
import { cognito } from './cognito.js'
import { github } from './github.js'
import { google } from './google.js'
import { keycloak } from './keycloak.js'
import { activeDirectory, ldap } from './ldap.js'
import { microsoft } from './microsoft.js'
import { genericOAuth2 } from './oauth2.js'
import { genericOidc } from './oidc.js'
import { okta } from './okta.js'

/** One module per sign-in service; a new type does not compile until it is here. */
export const SSO_SERVICES: Record<SsoTypeId, SsoService> = {
  microsoft, 'azure-b2c': azureB2c, cognito, google, keycloak, okta, github, oidc: genericOidc, oauth2: genericOAuth2, ldap, 'active-directory': activeDirectory,
}
