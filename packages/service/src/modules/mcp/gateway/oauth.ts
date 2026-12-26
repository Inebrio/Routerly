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
  /** What the sign-in was started for: the server must still be that when the token is saved. */
  target: AuthorizationTarget
  /** The server was deleted, changed or disconnected while the consent page was open. */
  cancelled?: true
  /** The `state` has been spent: kept until it expires so that a later removal still reaches the exchange. */
  used?: true
}

/** What an authorization belongs to: the address of the server and, when set by hand, the OAuth client. */
export interface AuthorizationTarget { url: string | undefined; clientId: string | undefined }
export const authorizationTarget = (server: McpServerConfig): AuthorizationTarget => ({ url: server.url, clientId: server.auth?.clientId })
/** Whether an authorization for `target` may still be used with `server`: it never follows a change of either. */
export const keepsAuthorization = (target: AuthorizationTarget, server: McpServerConfig): boolean =>
  !!server.auth && server.url === target.url && server.auth.clientId === target.clientId
// ponytail: single-use state kept in memory (10 min), lost on restart, like the SSO one; a shared store if ever clustered.
const pending = new Map<string, Pending>()
const sweep = () => { for (const [k, p] of pending) if (p.exp < Date.now()) pending.delete(k) }

/** Why a step of the sign-in failed, in words: never the raw body of a page that is not an OAuth answer. */
function cause(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'no answer in time'
  if (err.message === 'fetch failed') return `cannot connect (${err.cause?.code ?? err.cause?.message ?? 'network error'})`
  if (err.name === 'SyntaxError' || err.name === 'ZodError') return 'the answer is not valid OAuth metadata'
  return err.message.split('\n')[0]!.slice(0, 200)
}

export async function startOAuth(server: McpServerConfig, user: { id: string; email: string }): Promise<{ authorizationUrl: string; redirectUri: string }> {
  // The SDK swallows network errors and treats every non-answer as "no metadata": what the network said is kept here.
  let network: unknown
  let status = 0
  const base = fetcher(server)
  const fetchFn: typeof fetch = async (input, init) => {
    try {
      const res = await base(input, init)
      status = res.status
      return res
    } catch (e) {
      network = e
      status = 0
      throw e
    }
  }
  const redirectUri = await oauthCallbackUri()
  const failed = (why: string) => new OAuthError('mcp_server_oauth_discovery_failed', `OAuth discovery for "${server.id}" failed: ${why}`)

  const info = await discoverOAuthServerInfo(server.url!, { fetchFn }).catch((e) => { throw failed(cause(e)) })
  const { authorizationServerUrl, authorizationServerMetadata: metadata, resourceMetadata } = info
  // Without metadata there is no authorization server to talk to: unreachable, or a server without OAuth.
  if (!metadata) throw failed(network ? cause(network) : `no OAuth metadata at ${new URL(authorizationServerUrl).origin}: check the URL and that the server uses OAuth`)
  const scope = server.auth?.scope || resourceMetadata?.scopes_supported?.join(' ')

  let client: Pending['client']
  if (server.auth?.clientId) {
    client = { id: server.auth.clientId, ...(server.auth.clientSecret ? { secret: server.auth.clientSecret } : {}), dynamic: false }
  } else {
    const needsClient = (why: string) => new OAuthError('mcp_server_oauth_client_required', `The authorization server ${why}: create an OAuth client there and set its client ID`)
    if (!metadata.registration_endpoint) throw needsClient('does not register clients')
    status = 0
    // ponytail: registers a new client at every sign-in; reuse it if a provider ever limits registrations.
    try {
      const reg = await registerClient(authorizationServerUrl, {
        metadata, fetchFn, ...(scope ? { scope } : {}),
        clientMetadata: { client_name: 'Routerly', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
      })
      client = { id: reg.client_id, ...(reg.client_secret ? { secret: encryptCredential(reg.client_secret) } : {}), dynamic: true }
    } catch (e) {
      // A refusal is a 4xx answer; anything else (no answer, 429, 5xx, garbage) is the server failing.
      if (status >= 400 && status < 500 && status !== 429) throw needsClient(`refused to register Routerly (HTTP ${status})`)
      throw failed(`client registration: ${status ? `HTTP ${status}` : cause(e)}`)
    }
  }

  const state = randomBytes(24).toString('base64url')
  const resource = resourceMetadata?.resource
  const started = await startAuthorization(authorizationServerUrl, {
    metadata, clientInformation: { client_id: client.id }, redirectUrl: redirectUri, state,
    ...(scope ? { scope } : {}), ...(resource ? { resource: new URL(resource) } : {}),
  }).catch((e) => { throw failed(cause(e)) })

  sweep()
  pending.set(state, {
    serverId: server.id, user, verifier: started.codeVerifier, redirectUri, exp: Date.now() + 600_000, target: authorizationTarget(server),
    authorizationServerUrl, client, metadata, ...(resource ? { resource } : {}), ...(scope ? { scope } : {}),
  })
  return { authorizationUrl: started.authorizationUrl.toString(), redirectUri }
}

/** The sign-in attempt behind a `state` value, once. */
export function takePending(state: string | undefined): Pending | undefined {
  sweep()
  const p = state ? pending.get(state) : undefined
  if (!p || p.used) return undefined
  p.used = true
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

/**
 * Exchanges the code and stores the authorization. Throws if the authorization server refuses.
 * The exchange runs outside any lock; the token is saved under the lock of the server list (order
 * mcpServers, then mcpOauth) and only if the server is still what the sign-in was started for.
 * Otherwise nothing is saved, the new tokens are revoked and the answer says what happened.
 */
export async function finishOAuth(server: McpServerConfig, p: Pending, code: string): Promise<'saved' | 'changed' | 'deleted'> {
  const base = { ...(p.metadata ? { metadata: p.metadata as Record<string, unknown> } : {}), ...(p.resource ? { resource: p.resource } : {}), client: p.client }
  const tokens = await exchangeAuthorization(p.authorizationServerUrl, { ...tokenRequest(server, base), authorizationCode: code, codeVerifier: p.verifier, redirectUri: p.redirectUri })
  const scopes = tokens.scope ?? p.scope
  const state: McpOAuthState = {
    ...base, ...tokenFields(tokens), generation: randomUUID(), status: 'connected', authorizationServerUrl: p.authorizationServerUrl,
    ...(scopes ? { scopes } : {}), connectedAt: new Date().toISOString(), connectedBy: p.user,
  }
  let outcome = 'changed' as 'saved' | 'changed' | 'deleted'
  await updateConfig('mcpServers', async (servers) => {
    const current = servers.find((s) => s.id === server.id)
    if (!current) outcome = 'deleted'
    else if (keepsAuthorization(p.target, current)) {
      // `cancelled` is checked here: a disconnect sets it before it queues its removal.
      await updateConfig('mcpOauth', (all) => {
        if (p.cancelled) return all
        outcome = 'saved'
        return { ...all, [server.id]: state }
      })
    }
    return servers
  })
  if (outcome !== 'saved') void revokeAuthorization(server, state)
  return outcome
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

/**
 * The local half of a disconnect: what Routerly holds is forgotten, with no network call, so it can run
 * while the server list is locked. Returns what was removed, to be revoked after the lock is released.
 */
export async function removeAuthorization(serverId: string): Promise<McpOAuthState | undefined> {
  // Kept, not removed: the callback can say why, and audit who tried.
  for (const p of pending.values()) if (p.serverId === serverId) p.cancelled = true
  let old: McpOAuthState | undefined
  await updateConfig('mcpOauth', (all) => {
    old = all[serverId]
    if (!old) return all
    const { [serverId]: _gone, ...rest } = all
    return rest
  })
  refreshing.delete(serverId)
  return old
}

/** The remote half: asks the authorization server to revoke. It can take up to the server timeout. */
export const revokeAuthorization = (server: McpServerConfig, s: McpOAuthState): Promise<boolean> =>
  revoke(server, s, s.refreshToken ?? s.accessToken)

/** Forgets the authorization of a server (and revokes it). Local removal never depends on the remote answer. */
export async function disconnectOAuth(server: McpServerConfig): Promise<{ removed: boolean; remoteRevoked: boolean }> {
  const old = await removeAuthorization(server.id)
  if (!old) return { removed: false, remoteRevoked: false }
  return { removed: true, remoteRevoked: await revokeAuthorization(server, old) }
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
