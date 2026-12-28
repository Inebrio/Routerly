import type { SsoProvider } from '@routerly/shared'
import { oauthGet, pathValue } from '../oauth2.js'
import { oauthService, validEmail, SsoRefusal, type Identity } from './base.js'
import { plainError } from '../../../lib/api-error.js'

/** Generic OAuth 2.0: the fields of the userinfo answer named in the provider's params. */
export function oauth2Fields(p: SsoProvider, info: unknown): Identity {
  const get = (k: string) => pathValue(info, p.params[k] ?? '')
  const id = get('idField')
  if ((typeof id !== 'string' && typeof id !== 'number') || id === '') throw new SsoRefusal(plainError('sso_failed', `The userinfo answer has no "${p.params['idField']}" field`))
  const email = validEmail(get('emailField'))
  const raw = p.params['groupsField'] ? pathValue(info, p.params['groupsField']) : undefined
  const groups = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === 'string') : typeof raw === 'string' ? [raw] : []
  return { externalId: String(id), ...(email ? { email } : {}), groups }
}

export const genericOAuth2 = oauthService({
  type: 'oauth2',
  endpoints: (p) => ({ authorizationUrl: p['authorizationUrl']!, tokenUrl: p['tokenUrl']!, userinfoUrl: p['userinfoUrl']! }),
  testUserinfo: true,
  async identity(p, token) {
    return oauth2Fields(p, await oauthGet(genericOAuth2.endpoints(p.params).userinfoUrl, token))
  },
})
