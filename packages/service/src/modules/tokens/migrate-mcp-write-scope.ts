import { readConfig, writeConfig } from '../config/loader.js'
import { backupConfigFile } from '../config/backup.js'
import { rolePermissions } from './tokens.js'

/**
 * ROUT-1093: MCP tools that change configuration now need a token that names the permission in its
 * scope. An unscoped MCP token could mint router tokens until now, so those whose owner holds
 * `token:write` keep that one tool (L12: keep what runs today, open nothing new). `toggle_model` was
 * not kept: it flipped a flag routing does not read (removed in ROUT-1235). NOT idempotent by data (a token created after the
 * upgrade looks the same), so the caller runs it through `runOnce`. Returns how many tokens changed.
 */
export async function migrateMcpWriteScope(): Promise<number> {
  const users = await readConfig('users')
  let changed = 0
  const next = []
  for (const user of users) {
    const keeps = (await rolePermissions(user)).includes('token:write')
    if (!keeps || !user.accessTokens?.some((t) => t.audience === 'mcp' && !t.permissions)) {
      next.push(user)
      continue
    }
    next.push({
      ...user,
      accessTokens: user.accessTokens.map((t) => {
        if (t.audience !== 'mcp' || t.permissions) return t
        changed++
        return { ...t, legacyWriteTools: ['create_router_token'] }
      }),
    })
  }
  if (changed === 0) return 0
  await backupConfigFile('users', 'mcp-write-scope')
  await writeConfig('users', next)
  return changed
}
