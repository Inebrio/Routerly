import type { RoleConfig, SsoProvider, UserConfig } from '@routerly/shared'
import { isSsoAccount, ssoProviderIdOf } from '@routerly/shared'
import { resolvePermissions } from '../auth/roles.js'

/** A system that can really be used to sign in: active and tested after its last identity change. */
export const isValidProvider = (p: SsoProvider) => p.enabled && p.lastTest?.ok === true

/** Does a rule of this system hand out a role that can switch the local login back on (`settings:write`)? */
const grantsSettingsWrite = (p: SsoProvider, roles: RoleConfig[]) =>
  [...p.mappings.map((m) => m.roleId), ...(p.defaultRoleId ? [p.defaultRoleId] : [])].some((r) => resolvePermissions(r, roles).includes('settings:write'))

/**
 * Why "only SSO" is unsafe with these systems, accounts and roles, or null when somebody can still get in.
 * (a) a system that is active and tested; (b) a not-suspended account of such a system with `settings:write`,
 * whose system still grants that role.
 */
export function localLoginRisk(providers: SsoProvider[], users: UserConfig[], roles: RoleConfig[]): { field: string; message: string; variant: 'local_login_no_provider' | 'local_login_no_admin' } | null {
  const valid = providers.filter(isValidProvider)
  if (valid.length === 0) return { field: 'providers', variant: 'local_login_no_provider', message: 'No sign-in system is active and tested: enable one and run "Test connection" first' }
  const ok = users.some((u) => {
    const pid = ssoProviderIdOf(u)
    const p = isSsoAccount(u) && !u.suspendedAt && pid ? valid.find((v) => v.id === pid) : undefined
    return !!p && resolvePermissions(u.roleId, roles).includes('settings:write') && grantsSettingsWrite(p, roles)
  })
  return ok ? null : { field: 'accounts', variant: 'local_login_no_admin', message: 'No administrator can sign in through single sign-on yet (an account with Settings write permission on an active, tested system): the password login can be off only while such an account exists (sign in once as one)' }
}
