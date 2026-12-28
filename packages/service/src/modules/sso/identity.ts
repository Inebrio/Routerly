import type { SsoProvider } from '@routerly/shared'
import { normalizeSsoParams } from '@routerly/shared'
import { redactErrorInPlace, redactSecrets } from '../../lib/redact-secrets.js'
import { OidcError } from './oidc.js'
import { isPasswordService, SsoRefusal, type AuthCallback, type AuthRequest, type Hide, type Identity } from './services/base.js'
import { SSO_SERVICES } from './services/index.js'

/** Entry point of the routes: picks the service of the sign-in system and keeps secrets out of its errors. */

export { SsoRefusal, clearMetaCache, type Identity } from './services/base.js'

/** Where the browser goes to sign in. */
export function beginAuth(p: SsoProvider, c: AuthRequest): Promise<string> {
  const s = SSO_SERVICES[p.type]
  if (isPasswordService(s)) throw new Error(`Sign-in system "${p.id}" does not use a redirect`)
  return s.begin(p, c)
}

/** Runs a login step and strips every registered secret from its error: the other side may echo what we sent. */
async function redacted(run: (hide: Hide) => Promise<Identity>): Promise<Identity> {
  const secrets: string[] = []
  try {
    return await run((...values) => { for (const v of values) if (v) secrets.push(v, encodeURIComponent(v)) })
  } catch (err) {
    // A refusal carries its whole body: sentence and params are cleaned in place.
    if (err instanceof SsoRefusal) throw redactErrorInPlace(err, secrets)
    const clean = redactSecrets((err as Error).message, secrets)
    if (err instanceof OidcError) throw new OidcError(clean, err.code)
    throw new Error(clean)
  }
}

/** Code → identity. Throws OidcError (IdP down or wrong) or SsoRefusal (IdP answered, login not allowed). */
export const completeAuth = (p: SsoProvider, c: AuthCallback): Promise<Identity> => redacted((hide) => {
  const s = SSO_SERVICES[p.type]
  if (isPasswordService(s)) throw new Error(`Sign-in system "${p.id}" does not use a redirect`)
  return s.complete(p, c, hide)
})

/** User name and password → identity, same errors as `completeAuth`. */
export const authenticatePassword = (p: SsoProvider, username: string, password: string): Promise<Identity> => redacted((hide) => {
  const s = SSO_SERVICES[p.type]
  if (!isPasswordService(s)) throw new Error(`Sign-in system "${p.id}" does not take a password`)
  return s.authenticate(p, username, password, hide)
})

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
