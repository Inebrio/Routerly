import type { SsoConfig } from '@routerly/shared'

export interface SsoAccess { roleId: string; routerIds: string[] }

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
export function resolveAccess(groups: string[], cfg: Pick<SsoConfig, 'mappings' | 'defaultRoleId'>): SsoAccess | null {
  const hit = cfg.mappings.filter((m) => groups.includes(m.group))
  if (hit.length === 0) return cfg.defaultRoleId ? { roleId: cfg.defaultRoleId, routerIds: [] } : null
  const routerIds = hit.some((m) => m.routerIds.length === 0) ? [] : [...new Set(hit.flatMap((m) => m.routerIds))]
  return { roleId: hit[0]!.roleId, routerIds }
}

export const SSO_SESSION_MAX_HOURS_DEFAULT = 12

/** An SSO account can no longer refresh its session: SSO is off, or the IdP login is older than `sessionMaxHours` (or unknown). */
export function ssoSessionExpired(user: { ssoLoginAt?: string }, cfg: Pick<SsoConfig, 'enabled' | 'sessionMaxHours'> | undefined, now = Date.now()): boolean {
  if (!cfg?.enabled) return true
  const at = user.ssoLoginAt ? Date.parse(user.ssoLoginAt) : NaN
  return Number.isNaN(at) || now > at + (cfg.sessionMaxHours ?? SSO_SESSION_MAX_HOURS_DEFAULT) * 3_600_000
}
