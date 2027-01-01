import type { ApiErrorBody, ApiErrorParams, SsoProvider, SsoTestReason, SsoTypeId } from '@routerly/shared'
import { ssoTypeOf, SSO_EMAIL } from '@routerly/shared'
import { decryptCredential } from '../../../lib/crypto-cred.js'
import { authorizationUrl, basicCredential, discover, exchangeCode, formEncode, idpUnreachable, verifyIdToken, type OidcMetadata } from '../oidc.js'
import { oauthAuthorizationUrl, oauthExchange, type OAuthEndpoints } from '../oauth2.js'
import { groupsOf } from '../mapping.js'

/**
 * Contract of a sign-in service: every type (Google, Entra, GitHub...) is one module of this folder that builds
 * its own object with `oidcService` or `oauthService` and is listed in `index.ts`.
 */

/** What a sign-in system tells us about the person: the same shape for every type. */
export interface Identity { externalId: string; email?: string; groups: string[] }

/** The IdP answered, but this login is not allowed: `body` is the error answer (`apiError` or `plainError`). */
export class SsoRefusal extends Error {
  constructor(readonly body: ApiErrorBody) { super(body.message) }
  get code() { return this.body.error }
}

export interface AuthRequest { redirectUri: string; state: string; nonce: string; challenge: string }
export interface AuthCallback { redirectUri: string; code: string; verifier: string; nonce: string }
/** Values that must never reach a log, an audit entry or an API answer: each login registers its own. */
export type Hide = (...secrets: Array<string | undefined>) => void

/** What a successful connection test proved: a sentence of `SSO_TEST_MESSAGES` and its values. */
export interface TestProof { reason: SsoTestReason; params: ApiErrorParams }

interface ServiceBase {
  type: SsoTypeId
  /** Group-to-rule comparison ignores case (domains, GitHub names, Entra GUIDs, LDAP names). */
  ignoreCase: boolean
  /** Light reachability check; returns what it proved, throws `OidcError` otherwise. */
  test(p: SsoProvider): Promise<TestProof>
}

/** Sign-in by redirect to the identity provider (OIDC, OAuth 2.0). */
export interface RedirectService extends ServiceBase {
  begin(p: SsoProvider, c: AuthRequest): Promise<string>
  complete(p: SsoProvider, c: AuthCallback, hide: Hide): Promise<Identity>
}

/** Sign-in with a user name and password checked against a directory (LDAP). */
export interface PasswordService extends ServiceBase {
  authenticate(p: SsoProvider, username: string, password: string, hide: Hide): Promise<Identity>
}

export type SsoService = RedirectService | PasswordService
export const isPasswordService = (s: SsoService): s is PasswordService => 'authenticate' in s

export const secretOf = (p: SsoProvider): string | undefined => (p.clientSecret ? decryptCredential(p.clientSecret) : undefined)
const scopeOf = (p: SsoProvider) => p.scopes?.trim() || ssoTypeOf(p.type)!.defaultScopes
export const validEmail = (v: unknown): string | undefined => (typeof v === 'string' && SSO_EMAIL.test(v.trim()) ? v.trim() : undefined)

const META_TTL_MS = 5 * 60_000
const cached = new Map<string, { m: OidcMetadata; exp: number }>()
export const clearMetaCache = () => cached.clear()

/** Email (unless the IdP says it is unverified) and the groups of the configured claim. */
export function standardIdentity(p: SsoProvider, claims: Record<string, unknown>): Identity {
  const email = claims['email_verified'] === false ? undefined : validEmail(claims['email'])
  return { externalId: claims['sub'] as string, ...(email ? { email } : {}), groups: groupsOf(claims, p.groupsClaim ?? ssoTypeOf(p.type)!.defaultGroupsClaim) }
}

export interface OidcService extends RedirectService {
  issuer(params: Record<string, string>): string
  /** Claims of a verified ID token to identity. */
  identity(p: SsoProvider, claims: Record<string, unknown>, accessToken?: string): Identity | Promise<Identity>
}

export function oidcService(def: {
  type: SsoTypeId
  issuer: OidcService['issuer']
  identity?: OidcService['identity']
  ignoreCase?: boolean
  /** `false` when the discovery document names another issuer than the configured one (Azure AD B2C). */
  checkIssuer?: boolean
  /** Other `iss` values the provider documents. */
  extraIssuers?: string[]
}): OidcService {
  /** Cached 5 minutes; `fresh` asks the IdP again (a light check before sending the user there). */
  const meta = async (p: SsoProvider, fresh = false): Promise<OidcMetadata> => {
    const issuer = service.issuer(p.params)
    const c = cached.get(issuer)
    if (c && !fresh && c.exp > Date.now()) return c.m
    const m = await discover(issuer, undefined, { checkIssuer: def.checkIssuer !== false })
    cached.set(issuer, { m, exp: Date.now() + META_TTL_MS })
    return m
  }
  const service: OidcService = {
    type: def.type,
    ignoreCase: def.ignoreCase ?? false,
    issuer: def.issuer,
    identity: def.identity ?? standardIdentity,
    begin: async (p, c) => authorizationUrl(await meta(p, true), { clientId: p.clientId, ...c, scope: scopeOf(p) }),
    async complete(p, c, hide) {
      const secret = secretOf(p)
      hide(secret, c.code, c.verifier, ...(secret ? [formEncode(secret), basicCredential(p.clientId, secret)] : []))
      const m = await meta(p)
      const tokens = await exchangeCode(m, { clientId: p.clientId, ...(secret ? { clientSecret: secret } : {}), redirectUri: c.redirectUri, code: c.code, verifier: c.verifier })
      hide(tokens.idToken, tokens.accessToken)
      const claims = await verifyIdToken(m, tokens.idToken, { clientId: p.clientId, nonce: c.nonce, ...(def.extraIssuers ? { extraIssuers: def.extraIssuers } : {}) })
      return service.identity(p, claims, tokens.accessToken)
    },
    test: async (p) => ({ reason: 'sso_test_discovery', params: { issuer: (await meta(p, true)).issuer } }),
  }
  return service
}

export interface OAuthService extends RedirectService {
  endpoints(params: Record<string, string>): OAuthEndpoints
}

/** OAuth 2.0 without an ID token: the identity comes from the provider's API with the access token. */
export function oauthService(def: {
  type: SsoTypeId
  endpoints: OAuthService['endpoints']
  identity: (p: SsoProvider, token: string) => Promise<Identity>
  ignoreCase?: boolean
  /** The userinfo endpoint answers on a plain GET (the reachability check includes it). */
  testUserinfo?: boolean
}): OAuthService {
  const service: OAuthService = {
    type: def.type,
    ignoreCase: def.ignoreCase ?? false,
    endpoints: def.endpoints,
    begin: async (p, c) => oauthAuthorizationUrl(service.endpoints(p.params), { clientId: p.clientId, redirectUri: c.redirectUri, state: c.state, challenge: c.challenge, scope: scopeOf(p) }),
    async complete(p, c, hide) {
      const secret = secretOf(p)
      hide(secret, c.code, c.verifier, ...(secret ? [formEncode(secret), basicCredential(p.clientId, secret)] : []))
      const token = await oauthExchange(service.endpoints(p.params), { clientId: p.clientId, ...(secret ? { clientSecret: secret } : {}), redirectUri: c.redirectUri, code: c.code, verifier: c.verifier })
      hide(token)
      return def.identity(p, token)
    },
    async test(p) {
      const e = service.endpoints(p.params)
      for (const url of [e.authorizationUrl, e.tokenUrl, ...(def.testUserinfo ? [e.userinfoUrl] : [])]) {
        try { await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) }) } catch (err) { throw idpUnreachable(url, err, 5000) }
      }
      return { reason: 'sso_test_endpoints', params: {} }
    },
  }
  return service
}
