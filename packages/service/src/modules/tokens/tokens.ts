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

/** Mint a token record plus its raw value. The raw value is returned exactly once. */
export function mintToken(input: {
  name: string
  audience: TokenAudience
  expiresAt?: string | undefined
  permissions?: Permission[] | undefined
}): { raw: string; token: AccessToken } {
  const raw = `${ACCESS_TOKEN_PREFIX[input.audience]}${randomBytes(32).toString('hex')}`
  return {
    raw,
    token: {
      id: uuidv4(),
      name: input.name,
      audience: input.audience,
      tokenHash: hashToken(raw),
      tokenSnippet: raw.substring(0, 14),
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
  | { ok: false; reason: 'invalid' | 'expired' }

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
    if (token.expiresAt && new Date(token.expiresAt).getTime() <= Date.now()) return { ok: false, reason: 'expired' }
    const held = await rolePermissions(user)
    return { ok: true, user, token, permissions: token.permissions ? token.permissions.filter((p) => held.includes(p)) : held }
  }
  return { ok: false, reason: 'invalid' }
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
 * Routers a token may act on.
 *
 * A user is scoped by `routerIds` or by router membership. An unscoped user
 * (no routerIds, no membership anywhere) reaches every router, which is what
 * the dashboard already does today: `GET /api/routers` returns the full list to
 * any authenticated user. Permissions, not this list, are the real gate.
 */
export async function accessibleRouters(user: UserConfig): Promise<RouterConfig[]> {
  const routers = await readConfig('routers')
  const scoped = routers.filter(
    (p) => (user.routerIds ?? []).includes(p.id) || p.members?.some((m) => m.userId === user.id),
  )
  return scoped.length > 0 ? scoped : routers
}
