import type { SsoProvider, UserConfig } from '@routerly/shared'
import { SSO_SESSION_MAX_HOURS_DEFAULT } from '@routerly/shared'

export interface SsoAccess { roleId: string; routerIds: string[] }
export { SSO_SESSION_MAX_HOURS_DEFAULT }

/** Groups of an ID token claim: an array, or a single string, or nothing. */
export function groupsOf(claims: Record<string, unknown>, claim = 'groups'): string[] {
  const v = claims[claim]
  if (Array.isArray(v)) return v.filter((g): g is string => typeof g === 'string')
  return typeof v === 'string' ? [v] : []
}

/**
 * Role and routers for a set of IdP groups. The first matching rule (in order) gives the role;
 * the matching rules together give the routers: one rule with no router means every router.
 * No match: the default role (every router) or `null` = login refused.
 */
export function resolveAccess(groups: string[], cfg: Pick<SsoProvider, 'mappings' | 'defaultRoleId'>, ignoreCase = false): SsoAccess | null {
  const key = (g: string) => (ignoreCase ? g.toLowerCase() : g)
  const mine = new Set(groups.map(key))
  const hit = cfg.mappings.filter((m) => mine.has(key(m.group)))
  if (hit.length === 0) return cfg.defaultRoleId ? { roleId: cfg.defaultRoleId, routerIds: [] } : null
  const routerIds = hit.some((m) => m.routerIds.length === 0) ? [] : [...new Set(hit.flatMap((m) => m.routerIds))]
  return { roleId: hit[0]!.roleId, routerIds }
}

/** An SSO account can no longer refresh its session: its system is gone or off, or the IdP login is older than the system's `sessionMaxHours` (or unknown). */
export function ssoSessionExpired(user: Pick<UserConfig, 'ssoLoginAt'>, provider: Pick<SsoProvider, 'enabled' | 'sessionMaxHours'> | undefined, now = Date.now()): boolean {
  if (!provider?.enabled) return true
  const at = user.ssoLoginAt ? Date.parse(user.ssoLoginAt) : NaN
  return Number.isNaN(at) || now > at + (provider.sessionMaxHours ?? SSO_SESSION_MAX_HOURS_DEFAULT) * 3_600_000
}
