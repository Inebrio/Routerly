import { createHash, randomBytes } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import { v4 as uuidv4 } from 'uuid'
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_WARN_DAYS,
  type AccessToken,
  type Permission,
  type RouterConfig,
  type TokenAudience,
  type UserConfig,
} from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles } from '../auth/roles.js'
import { logAudit } from '../audit/logger.js'

const TOUCH_INTERVAL_MS = 60_000
const DAY_MS = 86_400_000

/** SHA-256, as for every random bearer token in the service (never bcrypt: not a password). */
export const hashToken = (raw: string): string => createHash('sha256').update(raw).digest('hex')

/** Audience of a raw value, from its prefix; undefined for anything else (a JWT, a router token). */
export function audienceOf(raw: string): TokenAudience | undefined {
  return (Object.keys(ACCESS_TOKEN_PREFIX) as TokenAudience[]).find((a) => raw.startsWith(ACCESS_TOKEN_PREFIX[a]))
}

/** A random secret value with its hash and display snippet: the one generator for tokens and gateway secrets. */
export function mintSecret(prefix: string): { raw: string; hash: string; snippet: string } {
  const raw = `${prefix}${randomBytes(32).toString('hex')}`
  return { raw, hash: hashToken(raw), snippet: raw.substring(0, 14) }
}

/** Mint a token record plus its raw value. The raw value is returned exactly once. */
export function mintToken(input: {
  name: string
  audience: TokenAudience
  expiresAt?: string | undefined
  permissions?: Permission[] | undefined
}): { raw: string; token: AccessToken } {
  const { raw, hash, snippet } = mintSecret(ACCESS_TOKEN_PREFIX[input.audience])
  return {
    raw,
    token: {
      id: uuidv4(),
      name: input.name,
      audience: input.audience,
      tokenHash: hash,
      tokenSnippet: snippet,
      createdAt: new Date().toISOString(),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.permissions ? { permissions: input.permissions } : {}),
    },
  }
}

/** Permissions of the user's role, resolved the same way the dashboard JWT hook does. */
export async function rolePermissions(user: UserConfig): Promise<Permission[]> {
  const customRoles = await readConfig('roles')
  return getEffectiveRoles(customRoles).find((r) => r.id === user.roleId)?.permissions ?? []
}

export type TokenAuth =
  | { ok: true; user: UserConfig; token: AccessToken; permissions: Permission[] }
  | { ok: false; reason: 'invalid' | 'expired' | 'suspended' }

/**
 * Resolve a raw bearer for one audience: known, unexpired. Effective
 * permissions = token scope (when present) ∩ the owner's current role, so a
 * role downgrade takes effect on existing tokens at once.
 */
export async function authenticateToken(raw: string, audience: TokenAudience): Promise<TokenAuth> {
  if (audienceOf(raw) !== audience) return { ok: false, reason: 'invalid' }
  const hash = hashToken(raw)
  const users = await readConfig('users')
  for (const user of users) {
    const token = user.accessTokens?.find((t) => t.tokenHash === hash && t.audience === audience)
    if (!token) continue
    return authorizeToken(user, token)
  }
  return { ok: false, reason: 'invalid' }
}

/** The rules every use of a stored token goes through: expiry, suspension, scope ∩ the owner's current role. */
export async function authorizeToken(user: UserConfig, token: AccessToken): Promise<TokenAuth> {
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) return { ok: false, reason: 'expired' }
  if (user.suspendedAt) return { ok: false, reason: 'suspended' } // SSO login refused (ROUT-626)
  const held = await rolePermissions(user)
  return { ok: true, user, token, permissions: token.permissions ? token.permissions.filter((p) => held.includes(p)) : held }
}

/** Same rules for a token already identified by owner and id (the MCP in-process calls): a revoked one is invalid. */
export async function authenticateTokenById(userId: string, tokenId: string): Promise<TokenAuth> {
  const user = (await readConfig('users')).find((u) => u.id === userId)
  const token = user?.accessTokens?.find((t) => t.id === tokenId)
  return user && token ? authorizeToken(user, token) : { ok: false, reason: 'invalid' }
}

const lastTouch = new Map<string, number>()

/**
 * Audit every use (token name included, never the value) and refresh
 * lastUsedAt, at most once a minute per token. Never throws: a failure here
 * must not fail an otherwise valid call.
 */
export async function recordTokenUse(endpoint: string, user: UserConfig, token: AccessToken): Promise<void> {
  void logAudit({
    userId: user.id,
    email: user.email,
    endpoint,
    action: 'access_token:use',
    result: 'success',
    details: { tokenId: token.id, tokenName: token.name, audience: token.audience },
  })
  const now = Date.now()
  if (now - (lastTouch.get(token.id) ?? 0) < TOUCH_INTERVAL_MS) return
  lastTouch.set(token.id, now)
  try {
    await updateConfig('users', (users) => {
      const t = users.find((u) => u.id === user.id)?.accessTokens?.find((x) => x.id === token.id)
      if (!t) return users
      t.lastUsedAt = new Date(now).toISOString()
      return [...users]
    })
  } catch { /* non-fatal */ }
}

/** Days left (rounded up) before expiry, or undefined when the token never expires. */
export function daysLeft(token: Pick<AccessToken, 'expiresAt'>): number | undefined {
  return token.expiresAt ? Math.ceil((new Date(token.expiresAt).getTime() - Date.now()) / DAY_MS) : undefined
}

/** Log a warning for every token that expires within the warning window. Returns how many. */
export async function warnExpiringTokens(log: Pick<FastifyBaseLogger, 'warn'>): Promise<number> {
  const limit = Date.now() + ACCESS_TOKEN_WARN_DAYS * DAY_MS
  let n = 0
  for (const user of await readConfig('users')) {
    for (const t of user.accessTokens ?? []) {
      const exp = t.expiresAt ? new Date(t.expiresAt).getTime() : Infinity
      if (exp > Date.now() && exp <= limit) {
        n++
        log.warn(`[access-token] token "${t.name}" (${t.audience}) of ${user.email} expires on ${t.expiresAt}; create a replacement and revoke this one`)
      }
    }
  }
  return n
}

/**
 * The one router-scope rule (ROUT-781), shared by API, trace, MCP and inbox.
 *
 * Returns the router ids the user may reach, or `null` for every router.
 * A user is limited when they have `routerIds` or an *assigned* membership.
 * A creator membership (added when the user created the router) never limits:
 * an unrestricted admin who creates a router stays unrestricted. A limited
 * user reaches routerIds plus every router they are a member of, so a router
 * they create is reachable. Permissions remain the real gate.
 */
export function routerScope(user: Pick<UserConfig, 'id' | 'routerIds'>, routers: RouterConfig[]): Set<string> | null {
  const ids = user.routerIds ?? []
  const mine = routers.filter((p) => p.members?.some((m) => m.userId === user.id))
  const assigned = mine.some((p) => p.members.some((m) => m.userId === user.id && m.origin !== 'creator'))
  if (ids.length === 0 && !assigned) return null
  return new Set([...ids, ...mine.map((p) => p.id)])
}

/** Routers a token may act on: `routerScope` applied to the stored routers. */
export async function accessibleRouters(user: UserConfig): Promise<RouterConfig[]> {
  const routers = await readConfig('routers')
  const scope = routerScope(user, routers)
  return scope ? routers.filter((p) => scope.has(p.id)) : routers
}
