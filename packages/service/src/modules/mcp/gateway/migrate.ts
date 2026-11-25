import type { McpServerConfig } from '@routerly/shared'
import { readConfig, writeConfig } from '../../config/loader.js'
import { backupConfigFile } from '../../config/backup.js'

/**
 * v1 -> v2 of the MCP gateway data (ROUT-588). Idempotent; keeps a backup before rewriting.
 *  - drops `allowPrivateNetwork` (every address is allowed now: LAN, localhost, link-local);
 *  - states `securityProfileId: null` explicitly (no profile unless the operator picks one);
 *  - states `transport: 'http'` explicitly (ROUT-829: every earlier server is an HTTP one);
 *  - makes sure `mcp-gateways.json` exists: no gateway is created and none is ever open by default.
 */
export async function migrateMcpGateway(): Promise<void> {
  await readConfig('mcpGateways')
  const servers = await readConfig('mcpServers')
  const stale = (s: McpServerConfig & { allowPrivateNetwork?: boolean }) => 'allowPrivateNetwork' in s || s.securityProfileId === undefined || s.transport === undefined
  if (!servers.some(stale)) return
  await backupConfigFile('mcpServers', 'mcp-v2')
  await writeConfig('mcpServers', servers.map((s) => {
    const { allowPrivateNetwork: _drop, ...rest } = s as McpServerConfig & { allowPrivateNetwork?: boolean }
    return { ...rest, transport: rest.transport ?? 'http', securityProfileId: rest.securityProfileId ?? null }
  }))
}
