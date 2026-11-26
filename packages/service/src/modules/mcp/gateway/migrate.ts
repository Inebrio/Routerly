import type { McpServerConfig } from '@routerly/shared'
import { readConfig, writeConfig } from '../../config/loader.js'
import { backupConfigFile } from '../../config/backup.js'

/**
 * MCP gateway data to the current shape (ROUT-588, ROUT-828). Idempotent; keeps a backup before rewriting.
 *  - drops `allowPrivateNetwork` (every address is allowed: LAN, localhost, link-local);
 *  - drops the server's own `limits` and security profiles, also per tool (an MCP server has neither: Carlo, 26/11);
 *    limits live on the gateway secrets;
 *  - states `transport: 'http'` explicitly (ROUT-829: every earlier server is an HTTP one);
 *  - makes sure `mcp-gateways.json` exists: no gateway is created and none is ever open by default.
 */
type OldTool = McpServerConfig['tools'][string] & { securityProfileId?: string | null }
type OldServer = Omit<McpServerConfig, 'tools'> & { tools: Record<string, OldTool>; allowPrivateNetwork?: boolean; securityProfileId?: string | null; limits?: unknown }

export async function migrateMcpGateway(): Promise<void> {
  await readConfig('mcpGateways')
  const servers = (await readConfig('mcpServers')) as OldServer[]
  const stale = (s: OldServer) => 'allowPrivateNetwork' in s || 'securityProfileId' in s || 'limits' in s
    || s.transport === undefined || Object.values(s.tools ?? {}).some((t) => 'securityProfileId' in t)
  if (!servers.some(stale)) return
  await backupConfigFile('mcpServers', 'mcp-v2')
  await writeConfig('mcpServers', servers.map((s) => {
    const { allowPrivateNetwork: _n, securityProfileId: _p, limits: _l, tools, ...rest } = s
    return { ...rest, transport: rest.transport ?? 'http', tools: Object.fromEntries(Object.entries(tools ?? {}).map(([name, { securityProfileId: _t, ...tool }]) => [name, tool])) }
  }))
}
