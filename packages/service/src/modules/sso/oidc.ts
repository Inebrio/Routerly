import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

/** Minimal OIDC relying party: authorization code + PKCE, ID token checked against the IdP's JWKS. No dependency. */

export interface OidcMetadata {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  jwks_uri: string
  token_endpoint_auth_methods_supported?: string[]
}

const b64u = (b: Buffer) => b.toString('base64url')

/** `code` = `sso_unreachable` when the IdP did not answer (network error, timeout); absent for an answer that is wrong. */
export class OidcError extends Error {
  constructor(message: string, readonly code?: 'sso_unreachable') { super(message) }
}

export const DISCOVERY_TIMEOUT_MS = 3_000
const IDP_TIMEOUT_MS = 5_000

export async function getJson(url: string, init?: RequestInit, timeoutMs = IDP_TIMEOUT_MS): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } }
    const why = e.name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : (e.cause?.code ?? e.message)
    throw new OidcError(`Identity provider unreachable (${new URL(url).host}): ${why}`, 'sso_unreachable')
  }
  if (!res.ok) {
    // The token endpoint says why in `error_description` (wrong client secret, code already used...): show it.
    const why = await (res.json() as Promise<{ error_description?: string; error?: string }>).then((b) => b.error_description ?? b.error, () => undefined)
    throw new OidcError(`${new URL(url).pathname} answered HTTP ${res.status}${why ? `: ${why}` : ''}`)
  }
  return (await res.json().catch(() => { throw new OidcError(`${new URL(url).pathname} did not return JSON`) })) as Record<string, unknown>
}

/** `checkIssuer: false` for providers whose discovery document names the tenant by GUID (Azure AD B2C): the id_token is then checked against the document's issuer. */
export async function discover(issuer: string, timeoutMs = DISCOVERY_TIMEOUT_MS, opts: { checkIssuer?: boolean } = {}): Promise<OidcMetadata> {
  const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
  const m = await getJson(url, undefined, timeoutMs)
  for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (typeof m[k] !== 'string') throw new OidcError(`discovery document has no ${k}`)
  }
  if (opts.checkIssuer !== false && (m['issuer'] as string).replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) throw new OidcError('issuer in the discovery document differs from the configured one')
  return m as unknown as OidcMetadata
}

export function pkcePair() {
  const verifier = b64u(randomBytes(32))
  return { verifier, challenge: b64u(createHash('sha256').update(verifier).digest()) }
}

export function authorizationUrl(meta: OidcMetadata, p: { clientId: string; redirectUri: string; state: string; nonce: string; challenge: string; scope?: string }): string {
  const u = new URL(meta.authorization_endpoint)
  u.search = new URLSearchParams({
    response_type: 'code', client_id: p.clientId, redirect_uri: p.redirectUri, scope: p.scope ?? 'openid email profile',
    state: p.state, nonce: p.nonce, code_challenge: p.challenge, code_challenge_method: 'S256',
  }).toString()
  return u.toString()
}

/** A value as `application/x-www-form-urlencoded` sends it. */
export const formEncode = (v: string) => new URLSearchParams({ v }).toString().slice(2)
export const basicCredential = (id: string, secret: string) => Buffer.from(`${formEncode(id)}:${formEncode(secret)}`).toString('base64')

/** Client authentication follows the discovery document: `client_secret_basic` is the OIDC default, `post` only when basic is not offered (RFC 6749 2.3.1). */
export async function exchangeCode(meta: OidcMetadata, p: { clientId: string; clientSecret?: string; redirectUri: string; code: string; verifier: string }): Promise<{ idToken: string; accessToken?: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier })
  const methods = meta.token_endpoint_auth_methods_supported
  if (p.clientSecret && (!methods || methods.includes('client_secret_basic'))) {
    headers['authorization'] = `Basic ${basicCredential(p.clientId, p.clientSecret)}`
  } else {
    body.set('client_id', p.clientId)
    if (p.clientSecret) body.set('client_secret', p.clientSecret)
  }
  const res = await getJson(meta.token_endpoint, { method: 'POST', headers, body })
  if (typeof res['id_token'] !== 'string') throw new OidcError('token endpoint returned no id_token')
  return { idToken: res['id_token'], ...(typeof res['access_token'] === 'string' ? { accessToken: res['access_token'] } : {}) }
}

/** Verify signature (RS256 / ES256 against the JWKS), issuer, audience, expiry and nonce. Returns the claims. */
export async function verifyIdToken(meta: OidcMetadata, idToken: string, p: { clientId: string; nonce: string; extraIssuers?: string[] }): Promise<Record<string, unknown>> {
  const [h, c, s] = idToken.split('.')
  if (!h || !c || !s) throw new OidcError('malformed id_token')
  const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg?: string; kid?: string }
  if (header.alg !== 'RS256' && header.alg !== 'ES256') throw new OidcError(`unsupported id_token algorithm ${String(header.alg)}`)
  const jwks = (await getJson(meta.jwks_uri))['keys'] as Array<Record<string, string> & { kid?: string; use?: string }> | undefined
  const candidates = (jwks ?? []).filter((k) => (!header.kid || k.kid === header.kid) && k.use !== 'enc')
  const data = Buffer.from(`${h}.${c}`)
  const sig = Buffer.from(s, 'base64url')
  const ok = candidates.some((jwk) => {
    try {
      const key = createPublicKey({ key: jwk as never, format: 'jwk' })
      return verify('sha256', data, header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, sig)
    } catch { return false }
  })
  if (!ok) throw new OidcError('id_token signature is not valid')
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString()) as Record<string, unknown>
  const iss = (claims['iss'] as string | undefined)?.replace(/\/+$/, '')
  if (![meta.issuer, ...(p.extraIssuers ?? [])].some((i) => i.replace(/\/+$/, '') === iss)) throw new OidcError('id_token issuer mismatch')
  const aud = claims['aud']
  if (!(Array.isArray(aud) ? aud.includes(p.clientId) : aud === p.clientId)) throw new OidcError('id_token audience mismatch')
  // OIDC Core 3.1.3.7: with several audiences, `azp` says who the token was issued to.
  if (Array.isArray(aud) && aud.length > 1 && claims['azp'] !== p.clientId) throw new OidcError('id_token authorized party mismatch')
  if (typeof claims['exp'] !== 'number' || claims['exp'] * 1000 < Date.now()) throw new OidcError('id_token expired')
  if (claims['nonce'] !== p.nonce) throw new OidcError('id_token nonce mismatch')
  if (typeof claims['sub'] !== 'string' || !claims['sub']) throw new OidcError('id_token has no sub')
  return claims
}
