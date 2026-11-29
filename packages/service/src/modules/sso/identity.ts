import type { SsoProvider } from '@routerly/shared'
import { normalizeSsoParams } from '@routerly/shared'
import { redactSecrets } from '../../lib/redact-secrets.js'
import { OidcError } from './oidc.js'
import { SsoRefusal, type AuthCallback, type AuthRequest, type Identity } from './services/base.js'
import { SSO_SERVICES } from './services/index.js'

/** Entry point of the routes: picks the service of the sign-in system and keeps secrets out of its errors. */

export { SsoRefusal, clearMetaCache, type Identity } from './services/base.js'

/** Where the browser goes to sign in. */
export const beginAuth = (p: SsoProvider, c: AuthRequest): Promise<string> => SSO_SERVICES[p.type].begin(p, c)

/** Code → identity. Throws OidcError (IdP down or wrong) or SsoRefusal (IdP answered, login not allowed). */
export async function completeAuth(p: SsoProvider, c: AuthCallback): Promise<Identity> {
  const secrets: string[] = []
  try {
    return await SSO_SERVICES[p.type].complete(p, c, (...values) => { for (const v of values) if (v) secrets.push(v, encodeURIComponent(v)) })
  } catch (err) {
    // The IdP may echo what we sent in its error text, which goes to the log and to the login page.
    const clean = redactSecrets((err as Error).message, secrets)
    if (err instanceof SsoRefusal) throw new SsoRefusal(err.code, clean)
    if (err instanceof OidcError) throw new OidcError(clean, err.code)
    throw new Error(clean)
  }
}

/** Light reachability check for the form ("Test connection"). Says what it proved. */
export async function testProvider(p: SsoProvider): Promise<{ ok: boolean; message: string }> {
  const { issues } = normalizeSsoParams(p.type, p.params)
  if (issues.length) return { ok: false, message: issues[0]!.message }
  try {
    return { ok: true, message: await SSO_SERVICES[p.type].test(p) }
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }
}
