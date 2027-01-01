import type { SsoProvider, SsoTestResult } from '@routerly/shared'
import { normalizeSsoParams, SSO_TEST_MESSAGES } from '@routerly/shared'
import { plainError, redactErrorBody } from '../../lib/api-error.js'
import { redactSecrets } from '../../lib/redact-secrets.js'
import { OidcError } from './oidc.js'
import { isPasswordService, SsoRefusal, type AuthCallback, type AuthRequest, type Hide, type Identity, type TestProof } from './services/base.js'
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
    if (err instanceof SsoRefusal) throw new SsoRefusal(redactErrorBody(err.body, secrets))
    if (err instanceof OidcError) throw new OidcError(redactErrorBody(err.body, secrets))
    throw new Error(redactSecrets((err as Error).message, secrets))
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

/** The English sentence of a test proof; a function replacement, so a value with `$` stays as it is. */
const proofText = ({ reason, params }: TestProof) => SSO_TEST_MESSAGES[reason].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name]))

/** Light reachability check for the form ("Test connection"). Says what it proved, or why it failed. */
export async function testProvider(p: SsoProvider): Promise<Omit<SsoTestResult, 'at'>> {
  const { issues } = normalizeSsoParams(p.type, p.params)
  if (issues.length) return { ok: false, ...plainError('validation_failed', issues[0]!.message) }
  try {
    const proof = await SSO_SERVICES[p.type].test(p)
    return { ok: true, message: proofText(proof), ...proof }
  } catch (err) {
    if (!(err instanceof OidcError)) return { ok: false, message: (err as Error).message }
    const { error, reason, message, params } = err.body
    return { ok: false, error, message, ...(reason ? { reason } : {}), ...(params ? { params } : {}) }
  }
}
