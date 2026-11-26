import { randomBytes, randomUUID } from 'node:crypto'
import {
  discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import { InvalidClientError, InvalidGrantError, UnauthorizedClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { AuthorizationServerMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { McpOAuthState, McpOAuthStatusView, McpServerConfig } from '@routerly/shared'
import { readConfig, updateConfig } from '../../config/loader.js'
import { logAudit } from '../../audit/logger.js'
import { decryptCredential, encryptCredential } from '../../../lib/crypto-cred.js'
import { publicRedirectUri } from '../../../lib/public-url.js'
import { UpstreamError } from './errors.js'

// MCP authorization (OAuth 2.1) for upstream servers, on the SDK's discovery / DCR / PKCE / token functions.
// Tokens are stored encrypted, apart from the server list, and written only here.

/** The server cannot be called until someone authorizes it (again). */
export class OAuthRequiredError extends UpstreamError {}
/** Problem while starting or finishing the sign-in; `code` is the API error code. */
export class OAuthError extends Error {
  constructor(public code: 'mcp_server_oauth_discovery_failed' | 'mcp_server_oauth_client_required', message: string) { super(message) }
}

export const oauthCallbackUri = () => publicRedirectUri('/api/mcp-servers/oauth/callback')

const fetcher = (server: McpServerConfig): typeof fetch => (input, init) =>
  fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(server.timeoutMs) })

const required = (server: McpServerConfig, why: string) => new OAuthRequiredError(`MCP server "${server.id}" ${why}`)
const NOT_AUTHORIZED = 'requires OAuth authorization'
const EXPIRED = 'authorization expired: authorize it again'

export function oauthStatus(state: McpOAuthState | undefined): McpOAuthStatusView {
  if (!state) return { status: 'not_connected' }
  const issuer = (state.metadata?.['issuer'] as string | undefined) ?? state.authorizationServerUrl
  return {
    status: state.status, issuer, ...(state.scopes ? { scopes: state.scopes } : {}),
    connectedAt: state.connectedAt, connectedBy: state.connectedBy.email,
    ...(state.expiresAt ? { expiresAt: new Date(state.expiresAt).toISOString() } : {}),
    client: state.client.dynamic ? 'dynamic' : 'manual',
  }
}

// ─── sign-in ─────────────────────────────────────────────────────────────────

interface Pending {
  serverId: string; user: { id: string; email: string }; verifier: string; redirectUri: string; exp: number
  authorizationServerUrl: string; metadata?: AuthorizationServerMetadata; resource?: string; scope?: string
  client: { id: string; secret?: string; dynamic: boolean }
}
// ponytail: single-use state kept in memory (10 min), lost on restart, like the SSO one; a shared store if ever clustered.
const pending = new Map<string, Pending>()
const sweep = () => { for (const [k, p] of pending) if (p.exp < Date.now()) pending.delete(k) }

export async function startOAuth(server: McpServerConfig, user: { id: string; email: string }): Promise<{ authorizationUrl: string; redirectUri: string }> {
  const fetchFn = fetcher(server)
  const redirectUri = await oauthCallbackUri()
  const failed = (e: unknown) => new OAuthError('mcp_server_oauth_discovery_failed', `OAuth discovery for "${server.id}" failed: ${(e as Error).message.slice(0, 200)}`)

  const info = await discoverOAuthServerInfo(server.url, { fetchFn }).catch((e) => { throw failed(e) })
  const { authorizationServerUrl, authorizationServerMetadata: metadata, resourceMetadata } = info
  const scope = server.auth?.scope || resourceMetadata?.scopes_supported?.join(' ')

  let client: Pending['client']
  if (server.auth?.clientId) {
    client = { id: server.auth.clientId, ...(server.auth.clientSecret ? { secret: server.auth.clientSecret } : {}), dynamic: false }
  } else {
    // ponytail: registers a new client at every sign-in; reuse it if a provider ever limits registrations.
    try {
      const reg = await registerClient(authorizationServerUrl, {
        ...(metadata ? { metadata } : {}), fetchFn, ...(scope ? { scope } : {}),
        clientMetadata: { client_name: 'Routerly', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
      })
      client = { id: reg.client_id, ...(reg.client_secret ? { secret: encryptCredential(reg.client_secret) } : {}), dynamic: true }
    } catch (e) {
      throw new OAuthError('mcp_server_oauth_client_required', `The authorization server did not register Routerly (${(e as Error).message.slice(0, 150)}): create an OAuth client there and set its client ID`)
    }
  }

  const state = randomBytes(24).toString('base64url')
  const resource = resourceMetadata?.resource
  const started = await startAuthorization(authorizationServerUrl, {
    ...(metadata ? { metadata } : {}), clientInformation: { client_id: client.id }, redirectUrl: redirectUri, state,
    ...(scope ? { scope } : {}), ...(resource ? { resource: new URL(resource) } : {}),
  }).catch((e) => { throw failed(e) })

  sweep()
  pending.set(state, {
    serverId: server.id, user, verifier: started.codeVerifier, redirectUri, exp: Date.now() + 600_000,
    authorizationServerUrl, client, ...(metadata ? { metadata } : {}), ...(resource ? { resource } : {}), ...(scope ? { scope } : {}),
  })
  return { authorizationUrl: started.authorizationUrl.toString(), redirectUri }
}

/** The sign-in attempt behind a `state` value, once. */
export function takePending(state: string | undefined): Pending | undefined {
  sweep()
  const p = state ? pending.get(state) : undefined
  if (p) pending.delete(state!)
  return p
}

const tokenFields = (t: OAuthTokens) => {
  const now = Date.now()
  return {
    accessToken: encryptCredential(t.access_token),
    ...(t.refresh_token ? { refreshToken: encryptCredential(t.refresh_token) } : {}),
    issuedAt: now,
    ...(t.expires_in ? { expiresAt: now + t.expires_in * 1000 } : {}),
  }
}
const clientInfo = (c: McpOAuthState['client']) => ({ client_id: c.id, ...(c.secret ? { client_secret: decryptCredential(c.secret) } : {}) })
const tokenRequest = (server: McpServerConfig, s: Pick<McpOAuthState, 'metadata' | 'resource' | 'client'>) => ({
  ...(s.metadata ? { metadata: s.metadata as AuthorizationServerMetadata } : {}),
  ...(s.resource ? { resource: new URL(s.resource) } : {}),
  clientInformation: clientInfo(s.client), fetchFn: fetcher(server),
})

/** Exchanges the code and stores the authorization. Throws if the authorization server refuses. */
export async function finishOAuth(server: McpServerConfig, p: Pending, code: string): Promise<void> {
  const base = { ...(p.metadata ? { metadata: p.metadata as Record<string, unknown> } : {}), ...(p.resource ? { resource: p.resource } : {}), client: p.client }
  const tokens = await exchangeAuthorization(p.authorizationServerUrl, { ...tokenRequest(server, base), authorizationCode: code, codeVerifier: p.verifier, redirectUri: p.redirectUri })
  const scopes = tokens.scope ?? p.scope
  const state: McpOAuthState = {
    ...base, ...tokenFields(tokens), generation: randomUUID(), status: 'connected', authorizationServerUrl: p.authorizationServerUrl,
    ...(scopes ? { scopes } : {}), connectedAt: new Date().toISOString(), connectedBy: p.user,
  }
  await updateConfig('mcpOauth', (all) => ({ ...all, [server.id]: state }))
}

// ─── tokens ──────────────────────────────────────────────────────────────────

/** Revokes at the authorization server, if it offers revocation (RFC 7009). */
async function revoke(server: McpServerConfig, s: McpOAuthState, token: string | undefined): Promise<boolean> {
  const endpoint = s.metadata?.['revocation_endpoint'] as string | undefined
  if (!endpoint || !token) return false
  try {
    const body = new URLSearchParams({ token: decryptCredential(token), ...clientInfo(s.client) })
    return (await fetcher(server)(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).ok
  } catch {
    return false
  }
}

/** Forgets the authorization of a server (and revokes it). Local removal never depends on the remote answer. */
export async function disconnectOAuth(server: McpServerConfig): Promise<{ removed: boolean; remoteRevoked: boolean }> {
  for (const [k, p] of pending) if (p.serverId === server.id) pending.delete(k)
  let old: McpOAuthState | undefined
  await updateConfig('mcpOauth', (all) => {
    old = all[server.id]
    if (!old) return all
    const { [server.id]: _gone, ...rest } = all
    return rest
  })
  refreshing.delete(server.id)
  if (!old) return { removed: false, remoteRevoked: false }
  return { removed: true, remoteRevoked: await revoke(server, old, old.refreshToken ?? old.accessToken) }
}

/** Marks the authorization as dead: the tokens are dropped and someone has to sign in again. */
export async function requireReauth(server: McpServerConfig, generation: string): Promise<void> {
  let changed = false
  await updateConfig('mcpOauth', (all) => {
    const s = all[server.id]
    if (!s || s.generation !== generation || s.status === 'reauth_required') return all
    changed = true
    const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = s
    return { ...all, [server.id]: { ...rest, status: 'reauth_required' as const } }
  })
  if (changed) {
    void logAudit({ userId: 'system', email: 'system', endpoint: 'MCP gateway', action: 'mcp-server:oauth-reauth-required', result: 'error', details: { id: server.id } })
  }
}

/** Refresh ahead of expiry: 10% of the token's lifetime, between 5 and 60 seconds. */
export function expiring(s: Pick<McpOAuthState, 'issuedAt' | 'expiresAt'>, now = Date.now()): boolean {
  if (!s.expiresAt) return false
  return s.expiresAt - now <= Math.min(60_000, Math.max(5_000, (s.expiresAt - s.issuedAt) * 0.1))
}

// ponytail: one refresh in flight per server in this process; a shared lock if the service ever runs clustered.
const refreshing = new Map<string, Promise<string>>()

async function refresh(server: McpServerConfig, s: McpOAuthState): Promise<string> {
  let tokens: OAuthTokens
  try {
    tokens = await refreshAuthorization(s.authorizationServerUrl, { ...tokenRequest(server, s), refreshToken: decryptCredential(s.refreshToken!) })
  } catch (e) {
    if (e instanceof InvalidGrantError || e instanceof InvalidClientError || e instanceof UnauthorizedClientError) {
      await requireReauth(server, s.generation)
      throw required(server, EXPIRED)
    }
    throw new UpstreamError(`Token refresh for MCP server "${server.id}" failed: ${(e as Error).message.slice(0, 200)}`)
  }
  const next = tokenFields(tokens)
  let saved = false
  await updateConfig('mcpOauth', (all) => {
    const cur = all[server.id]
    if (cur?.generation !== s.generation) return all
    saved = true
    const { expiresAt: _old, ...rest } = cur
    return { ...all, [server.id]: { ...rest, ...next } }
  })
  if (!saved) {
    // Disconnected, deleted or signed in again meanwhile: the new tokens are not ours to keep.
    void revoke(server, s, next.refreshToken ?? next.accessToken)
    throw required(server, 'authorization was removed')
  }
  return tokens.access_token
}

/**
 * The access token to send now, refreshed once for all concurrent callers when it is about to expire.
 * `rejected` = the token the upstream just answered 401 to.
 */
export async function accessToken(server: McpServerConfig, rejected?: string): Promise<{ token: string; generation: string }> {
  const s = (await readConfig('mcpOauth'))[server.id]
  if (!s) throw required(server, NOT_AUTHORIZED)
  if (s.status === 'reauth_required' || !s.accessToken) throw required(server, EXPIRED)
  const current = decryptCredential(s.accessToken)
  const stale = current === rejected || expiring(s)
  if (!stale) return { token: current, generation: s.generation }
  if (!s.refreshToken) {
    if (current !== rejected && s.expiresAt! > Date.now()) return { token: current, generation: s.generation }
    await requireReauth(server, s.generation)
    throw required(server, EXPIRED)
  }
  let run = refreshing.get(server.id)
  if (!run) {
    run = refresh(server, s).finally(() => { if (refreshing.get(server.id) === run) refreshing.delete(server.id) })
    refreshing.set(server.id, run)
  }
  return { token: await run, generation: s.generation }
}
