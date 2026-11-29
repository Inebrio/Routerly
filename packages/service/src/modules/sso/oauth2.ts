import { OidcError } from './oidc.js'

/** OAuth 2.0 authorization code + PKCE, for providers without an ID token (GitHub, generic OAuth 2.0). Identity = userinfo after the code exchange. */

export interface OAuthEndpoints { authorizationUrl: string; tokenUrl: string; userinfoUrl: string }

const TIMEOUT_MS = 5_000
const UA = 'Routerly-SSO'

export function oauthAuthorizationUrl(e: OAuthEndpoints, p: { clientId: string; redirectUri: string; state: string; challenge: string; scope: string }): string {
  const u = new URL(e.authorizationUrl)
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: p.clientId, redirect_uri: p.redirectUri, scope: p.scope, state: p.state, code_challenge: p.challenge, code_challenge_method: 'S256' })) u.searchParams.set(k, v)
  return u.toString()
}

/** GET/POST returning JSON and the `Link` header. Network failure = `sso_unreachable`; HTTP error or an `error` field in the body (GitHub answers 200) = OidcError with the reason. */
export async function oauthFetch(url: string, init?: RequestInit): Promise<{ body: unknown; link: string | null }> {
  let res: Response
  try {
    res = await fetch(url, { ...init, headers: { accept: 'application/json', 'user-agent': UA, ...(init?.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } }
    throw new OidcError(`Identity provider unreachable (${new URL(url).host}): ${e.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} s` : (e.cause?.code ?? e.message)}`, 'sso_unreachable')
  }
  const body = await res.json().catch(() => undefined) as Record<string, unknown> | undefined
  const reason = (b: Record<string, unknown> | undefined) => (typeof b?.['error_description'] === 'string' ? b['error_description'] : typeof b?.['error'] === 'string' ? b['error'] : typeof b?.['message'] === 'string' ? b['message'] : undefined)
  if (!res.ok) throw new OidcError(`${new URL(url).pathname} answered HTTP ${res.status}${reason(body) ? `: ${reason(body)}` : ''}`)
  if (body === undefined) throw new OidcError(`${new URL(url).pathname} did not return JSON`)
  if (!Array.isArray(body) && typeof body['error'] === 'string') throw new OidcError(`${new URL(url).pathname}: ${reason(body)}`)
  return { body, link: res.headers.get('link') }
}

export async function oauthExchange(e: OAuthEndpoints, p: { clientId: string; clientSecret?: string; redirectUri: string; code: string; verifier: string }): Promise<string> {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, client_id: p.clientId, code_verifier: p.verifier })
  if (p.clientSecret) body.set('client_secret', p.clientSecret)
  const { body: res } = await oauthFetch(e.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
  const token = (res as Record<string, unknown>)['access_token']
  if (typeof token !== 'string' || !token) throw new OidcError('token endpoint returned no access_token')
  return token
}

export async function oauthGet(url: string, token: string, headers: Record<string, string> = {}): Promise<unknown> {
  return (await oauthFetch(url, { headers: { ...headers, authorization: `Bearer ${token}` } })).body
}

/** Every page of a list endpoint that paginates with `Link: <...>; rel="next"` (at most 10 pages), same origin only: the token never follows a link elsewhere. */
export async function oauthGetAll(url: string, token: string, headers: Record<string, string> = {}): Promise<unknown[]> {
  const out: unknown[] = []
  let next: string | undefined = url
  for (let i = 0; next && i < 10; i++) {
    if (new URL(next).origin !== new URL(url).origin) throw new OidcError('the next page link points to another origin')
    const r: { body: unknown; link: string | null } = await oauthFetch(next, { headers: { ...headers, authorization: `Bearer ${token}` } })
    if (Array.isArray(r.body)) out.push(...r.body)
    next = /<([^>]+)>;\s*rel="next"/.exec(r.link ?? '')?.[1]
  }
  return out
}

/** Value at a dotted path (`data.groups`) of a JSON object. */
export function pathValue(o: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o)
}
