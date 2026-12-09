import type { McpGatewayConfig, McpServerConfig } from '@routerly/shared'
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
  const gateways = await readConfig('mcpGateways')
  const servers = (await readConfig('mcpServers')) as OldServer[]
  const stale = (s: OldServer) => 'allowPrivateNetwork' in s || 'securityProfileId' in s || 'limits' in s
    || s.transport === undefined || Object.values(s.tools ?? {}).some((t) => 'securityProfileId' in t)
  await addMembers(gateways, servers)
  if (!servers.some(stale)) return
  await backupConfigFile('mcpServers', 'mcp-v2')
  await writeConfig('mcpServers', servers.map((s) => {
    const { allowPrivateNetwork: _n, securityProfileId: _p, limits: _l, tools, ...rest } = s
    return { ...rest, transport: rest.transport ?? 'http', tools: Object.fromEntries(Object.entries(tools ?? {}).map(([name, { securityProfileId: _t, ...tool }]) => [name, tool])) }
  }))
}

/**
 * Gateway members (ROUT-1354): `servers` = the registered servers that `exposes` already named, so what a gateway
 * offers does not change. Keys of servers that no longer exist are dropped. Nothing is added by default (L12).
 */
async function addMembers(gateways: McpGatewayConfig[], servers: { id: string }[]): Promise<void> {
  if (gateways.every((g) => Array.isArray(g.servers))) return
  const known = new Set(servers.map((s) => s.id))
  await backupConfigFile('mcpGateways', 'members')
  await writeConfig('mcpGateways', gateways.map((g) => {
    if (Array.isArray(g.servers)) return g
    const exposes = Object.fromEntries(Object.entries(g.exposes ?? {}).filter(([id]) => known.has(id)))
    return { ...g, servers: Object.keys(exposes), exposes }
  }))
}
