import type { SsoProvider } from '@routerly/shared'
import { normalizeSsoParams, parseDomains, ssoIssuer, ssoOAuthEndpoints, ssoTypeOf, SSO_EMAIL } from '@routerly/shared'
import { decryptCredential } from '../../lib/crypto-cred.js'
import { authorizationUrl, discover, exchangeCode, OidcError, verifyIdToken, type OidcMetadata } from './oidc.js'
import { oauthAuthorizationUrl, oauthExchange, oauthGet, oauthGetAll, pathValue } from './oauth2.js'
import { groupsOf } from './mapping.js'

/** What a sign-in system tells us about the person: the same shape for every type. */
export interface Identity { externalId: string; email?: string; groups: string[] }

export type RefusalCode = 'sso_failed' | 'sso_domain_not_allowed' | 'sso_groups_overage'
/** The IdP answered, but this login is not allowed. */
export class SsoRefusal extends Error { constructor(readonly code: RefusalCode, message: string) { super(message) } }

const META_TTL_MS = 5 * 60_000
const cached = new Map<string, { m: OidcMetadata; exp: number }>()
export const clearMetaCache = () => cached.clear()

/** Discovery document, cached 5 minutes; `fresh` asks the IdP again (a light check before sending the user there). */
export async function meta(p: SsoProvider, fresh = false): Promise<OidcMetadata> {
  const issuer = ssoIssuer(p.type, p.params)!
  const c = cached.get(issuer)
  if (c && !fresh && c.exp > Date.now()) return c.m
  const m = await discover(issuer, undefined, { checkIssuer: p.type !== 'azure-b2c' })
  cached.set(issuer, { m, exp: Date.now() + META_TTL_MS })
  return m
}

export const secretOf = (p: SsoProvider): string | undefined => (p.clientSecret ? decryptCredential(p.clientSecret) : undefined)
const scopeOf = (p: SsoProvider) => p.scopes?.trim() || ssoTypeOf(p.type)!.defaultScopes

/** Where the browser goes to sign in. */
export async function beginAuth(p: SsoProvider, c: { redirectUri: string; state: string; nonce: string; challenge: string }): Promise<string> {
  if (ssoTypeOf(p.type)!.protocol === 'oidc') return authorizationUrl(await meta(p, true), { clientId: p.clientId, ...c, scope: scopeOf(p) })
  return oauthAuthorizationUrl(ssoOAuthEndpoints(p.type, p.params)!, { clientId: p.clientId, redirectUri: c.redirectUri, state: c.state, challenge: c.challenge, scope: scopeOf(p) })
}

const validEmail = (v: unknown): string | undefined => (typeof v === 'string' && SSO_EMAIL.test(v.trim()) ? v.trim() : undefined)

/** Code → identity. Throws OidcError (IdP down or wrong) or SsoRefusal (IdP answered, login not allowed). */
export async function completeAuth(p: SsoProvider, c: { redirectUri: string; code: string; verifier: string; nonce: string }): Promise<Identity> {
  const secret = secretOf(p)
  if (p.type === 'github') return githubIdentity(p, await oauthExchange(ssoOAuthEndpoints('github', {})!, { clientId: p.clientId, ...(secret ? { clientSecret: secret } : {}), redirectUri: c.redirectUri, code: c.code, verifier: c.verifier }))
  if (p.type === 'oauth2') return oauth2Identity(p, await oauthExchange(ssoOAuthEndpoints('oauth2', p.params)!, { clientId: p.clientId, ...(secret ? { clientSecret: secret } : {}), redirectUri: c.redirectUri, code: c.code, verifier: c.verifier }))
  const m = await meta(p)
  const idToken = await exchangeCode(m, { clientId: p.clientId, ...(secret ? { clientSecret: secret } : {}), redirectUri: c.redirectUri, code: c.code, verifier: c.verifier })
  const claims = await verifyIdToken(m, idToken, { clientId: p.clientId, nonce: c.nonce })
  return oidcIdentity(p, claims)
}

/** Pure part of an OIDC login (tested without a network): the claims of a verified ID token. */
export function oidcIdentity(p: SsoProvider, claims: Record<string, unknown>): Identity {
  const sub = claims['sub'] as string
  const email = claims['email_verified'] === false ? undefined : validEmail(claims['email'])
  if (p.type === 'google') {
    const hd = typeof claims['hd'] === 'string' ? claims['hd'].toLowerCase() : ''
    if (!hd || !parseDomains(p.params['allowedDomains']).includes(hd)) throw new SsoRefusal('sso_domain_not_allowed', hd ? `The Google Workspace domain "${hd}" is not allowed` : 'Only Google Workspace accounts of the allowed domains can sign in (personal Google accounts cannot)')
    return { externalId: sub, ...(email ? { email } : {}), groups: [hd] }
  }
  if (p.type === 'microsoft') {
    const names = claims['_claim_names'] as Record<string, unknown> | undefined
    if (names?.['groups'] !== undefined || claims['hasgroups'] === true) throw new SsoRefusal('sso_groups_overage', 'The user belongs to too many Microsoft Entra groups for the token to list them: reduce the groups sent in the app registration (group assignment) and sign in again')
  }
  return { externalId: sub, ...(email ? { email } : {}), groups: groupsOf(claims, p.groupsClaim ?? ssoTypeOf(p.type)!.defaultGroupsClaim) }
}

/** Generic OAuth 2.0: the fields of the userinfo answer named in the provider's params. */
export function oauth2Fields(p: SsoProvider, info: unknown): Identity {
  const get = (k: string) => pathValue(info, p.params[k] ?? '')
  const id = get('idField')
  if ((typeof id !== 'string' && typeof id !== 'number') || id === '') throw new SsoRefusal('sso_failed', `The userinfo answer has no "${p.params['idField']}" field`)
  const email = validEmail(get('emailField'))
  const raw = p.params['groupsField'] ? pathValue(info, p.params['groupsField']) : undefined
  const groups = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === 'string') : typeof raw === 'string' ? [raw] : []
  return { externalId: String(id), ...(email ? { email } : {}), groups }
}

async function oauth2Identity(p: SsoProvider, token: string): Promise<Identity> {
  return oauth2Fields(p, await oauthGet(ssoOAuthEndpoints('oauth2', p.params)!.userinfoUrl, token))
}

/** GitHub: numeric id, primary verified email, groups `org` and `org/team`. Orgs with OAuth App restrictions are not visible. */
async function githubIdentity(_p: SsoProvider, token: string): Promise<Identity> {
  const api = 'https://api.github.com'
  const user = await oauthGet(`${api}/user`, token) as { id?: number }
  if (typeof user.id !== 'number') throw new OidcError('GitHub answered without a user id')
  const emails = await oauthGetAll(`${api}/user/emails?per_page=100`, token) as Array<{ email?: string; primary?: boolean; verified?: boolean }>
  const email = emails.find((e) => e.primary && e.verified)?.email
  if (!email) throw new SsoRefusal('sso_failed', 'No verified email on the GitHub account')
  const orgs = await oauthGetAll(`${api}/user/orgs?per_page=100`, token) as Array<{ login?: string }>
  const teams = await oauthGetAll(`${api}/user/teams?per_page=100`, token) as Array<{ slug?: string; organization?: { login?: string } }>
  const groups = [...orgs.flatMap((o) => (o.login ? [o.login] : [])), ...teams.flatMap((t) => (t.slug && t.organization?.login ? [`${t.organization.login}/${t.slug}`] : []))]
  return { externalId: String(user.id), ...(validEmail(email) ? { email } : {}), groups }
}

/** Light reachability check for the form ("Prova connessione"). OIDC types: the discovery document. OAuth 2.0: the endpoints answer. Says what it proved. */
export async function testProvider(p: SsoProvider): Promise<{ ok: boolean; message: string }> {
  const d = ssoTypeOf(p.type)!
  const { issues } = normalizeSsoParams(p.type, p.params)
  if (issues.length) return { ok: false, message: issues[0]!.message }
  try {
    if (d.protocol === 'oidc') {
      const m = await meta(p, true)
      return { ok: true, message: `Discovery document read (${m.issuer})` }
    }
    const e = ssoOAuthEndpoints(p.type, p.params)!
    const urls = p.type === 'github' ? [e.authorizationUrl, e.tokenUrl] : [e.authorizationUrl, e.tokenUrl, e.userinfoUrl]
    for (const url of urls) {
      try { await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) }) } catch (err) { throw new OidcError(`Identity provider unreachable (${new URL(url).host}): ${(err as Error).message}`, 'sso_unreachable') }
    }
    return { ok: true, message: 'The endpoints answer (reachability only: the login itself is not tried)' }
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }
}
