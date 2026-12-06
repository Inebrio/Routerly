import type { SsoProvider } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { backupConfigFile } from '../config/backup.js'
import { encryptCredential, decryptCredential } from '../../lib/crypto-cred.js'

/**
 * `settings.sso` (one OIDC config) and `source:'oidc'` accounts become the sign-in system `oidc` and `source:'sso'`
 * accounts that point at it (ROUT-626). Each step looks at its own state, so it is idempotent and safe after a crash
 * between steps. Every rewrite is preceded by a backup. The redirect URI does not change: the client registered at the IdP keeps working.
 */
export async function migrateSso(): Promise<{ provider: boolean; users: number; settings: boolean }> {
  const out = { provider: false, users: 0, settings: false }
  const legacy = (await readConfig('settings')).sso
  let providers = await readConfig('ssoProviders')

  if (legacy && !providers.some((p) => p.id === 'oidc')) {
    await backupConfigFile('settings', 'sso-providers')
    const issuer = legacy.issuer.replace(/\/+$/, '')
    const secret = legacy.clientSecret ? (() => { try { decryptCredential(legacy.clientSecret!); return legacy.clientSecret! } catch { return encryptCredential(legacy.clientSecret!) } })() : undefined
    const provider: SsoProvider = {
      id: 'oidc', label: new URL(issuer).host, type: 'oidc', enabled: legacy.enabled, params: { issuer }, clientId: legacy.clientId,
      ...(secret ? { clientSecret: secret } : {}),
      mappings: legacy.mappings,
      ...(legacy.defaultRoleId ? { defaultRoleId: legacy.defaultRoleId } : {}),
      ...(legacy.groupsClaim ? { groupsClaim: legacy.groupsClaim } : {}),
      ...(legacy.sessionMaxHours ? { sessionMaxHours: legacy.sessionMaxHours } : {}),
    }
    await updateConfig('ssoProviders', (list) => (list.some((p) => p.id === 'oidc') ? list : [...list, provider]))
    out.provider = true
    providers = await readConfig('ssoProviders')
  }

  const users = await readConfig('users')
  if (users.some((u) => u.source === 'oidc')) {
    await backupConfigFile('users', 'sso-providers')
    await updateConfig('users', (all) => all.map((u) => {
      if (u.source !== 'oidc') return u
      out.users++
      return { ...u, source: 'sso' as const, ssoProviderId: u.ssoProviderId ?? 'oidc' }
    }))
  }

  if (legacy && providers.some((p) => p.id === 'oidc')) {
    await updateConfig('settings', ({ sso: _gone, ...rest }) => rest)
    out.settings = true
  }
  return out
}
