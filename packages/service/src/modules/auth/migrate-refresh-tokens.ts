import type { UserConfig } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { backupConfigFile } from '../config/backup.js'
import { logAudit } from '../audit/logger.js'

type Legacy = UserConfig & { refreshTokenHash?: string }

/**
 * The single `refreshTokenHash` of an account becomes the first entry of `refreshTokens` (ROUT-827), so open
 * sessions stay valid. Idempotent by data: it only looks for the old field. `users.json` is backed up first.
 */
export async function migrateRefreshTokens(): Promise<number> {
  if (!(await readConfig('users') as Legacy[]).some((u) => 'refreshTokenHash' in u)) return 0
  await backupConfigFile('users', 'refresh-tokens')
  let moved = 0
  const createdAt = new Date().toISOString()
  await updateConfig('users', (users) => users.map((u) => {
    if (!('refreshTokenHash' in u)) return u
    const { refreshTokenHash, ...rest } = u as Legacy
    moved++
    return refreshTokenHash ? { ...rest, refreshTokens: [...(rest.refreshTokens ?? []), { hash: refreshTokenHash, createdAt }] } : rest
  }))
  void logAudit({ userId: 'system', email: 'system', endpoint: 'startup migration', action: 'config:migrate', result: 'success', details: { migration: 'refresh-tokens-rout-827', accounts: moved } })
  return moved
}
