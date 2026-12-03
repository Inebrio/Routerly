import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ACCESS_TOKEN_PREFIX, MCP_GATEWAY_SECRET_PREFIX, type McpGatewayConfig, type McpGatewaySecret } from '@routerly/shared'
import { extractRouterToken } from '../../auth/auth.js'
import { readConfig, updateConfig } from '../../config/loader.js'
import { authenticateToken, hashToken, recordTokenUse } from '../../tokens/tokens.js'
import { logAudit } from '../../audit/logger.js'
import { callGatewayTool, listGatewayTools, type GatewayCaller } from './gateway.js'

/**
 * `POST /mcp/gateways/:id`: a named endpoint offered to MCP clients (Streamable HTTP, stateless,
 * like `/mcp`). Self-authenticating; the way in is the gateway's `access` mode, not the role:
 *  1. a gateway secret (`sk-rt-mcpgw-`): its hash is looked up on EVERY request, no cache, so a
 *     revocation or an expiry applies to the next call;
 *  2. a personal MCP token (`sk-rt-mcp-`) whose effective permissions include `mcpgw:use`;
 *  3. no credential, only when the gateway is `open`: the call is recorded as anonymous.
 * Any other credential is a 401 that says nothing about which part was wrong.
 */
const TOUCH_INTERVAL_MS = 60_000
const lastTouch = new Map<string, number>()

const rpcError = (code: number, message: string) => ({ jsonrpc: '2.0', error: { code, message }, id: null })

async function touchSecret(gatewayId: string, secretId: string): Promise<void> {
  const now = Date.now()
  if (now - (lastTouch.get(secretId) ?? 0) < TOUCH_INTERVAL_MS) return
  lastTouch.set(secretId, now)
  await updateConfig('mcpGateways', (all) => {
    const s = all.find((g) => g.id === gatewayId)?.secrets.find((x) => x.id === secretId)
    if (s) s.lastUsedAt = new Date(now).toISOString()
    return [...all]
  }).catch(() => {})
}

type Resolved = { caller: GatewayCaller } | { unauthorized: true }

async function authenticate(gw: McpGatewayConfig, bearer: string | undefined): Promise<Resolved> {
  if (!bearer) return gw.access === 'open' ? { caller: { kind: 'anonymous' } } : { unauthorized: true }
  if (bearer.startsWith(MCP_GATEWAY_SECRET_PREFIX)) {
    const hash = hashToken(bearer)
    const secret: McpGatewaySecret | undefined = gw.secrets.find((s) => s.secretHash === hash)
    if (!secret || (secret.expiresAt && new Date(secret.expiresAt).getTime() <= Date.now())) return { unauthorized: true }
    void touchSecret(gw.id, secret.id)
    return { caller: { kind: 'secret', secret } }
  }
  if (bearer.startsWith(ACCESS_TOKEN_PREFIX.mcp)) {
    const auth = await authenticateToken(bearer, 'mcp')
    if (!auth.ok || !auth.permissions.includes('mcpgw:use')) return { unauthorized: true }
    void recordTokenUse(`MCP /mcp/gateways/${gw.id}`, auth.user, auth.token)
    return { caller: { kind: 'user', user: auth.user, tokenId: auth.token.id, permissions: auth.permissions } }
  }
  return { unauthorized: true }
}

function buildGatewayServer(gw: McpGatewayConfig, caller: GatewayCaller): Server {
  const server = new Server({ name: `routerly-gateway-${gw.id}`, version: '0.6.1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await listGatewayTools(gw, caller) }))
  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => callGatewayTool(gw, caller, req.params.name, req.params.arguments))
  return server
}

export const mcpGatewayHttpRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Params: { id: string } }>('/mcp/gateways/:id', async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const gw = (await readConfig('mcpGateways')).find((g) => g.id === request.params.id)
    // Unknown and disabled look the same: nothing to learn about gateways that do not serve.
    if (!gw || !gw.enabled) return reply.status(404).send(rpcError(-32004, 'Gateway not found'))

    const resolved = await authenticate(gw, extractRouterToken(request.headers) ?? undefined)
    if ('unauthorized' in resolved) {
      void logAudit({ userId: 'unknown', email: 'unknown', endpoint: `POST /mcp/gateways/${gw.id}`, action: 'mcp-gateway:auth', result: 'forbidden', details: { gatewayId: gw.id } })
      return reply.status(401).header('WWW-Authenticate', 'Bearer').send(rpcError(-32001, 'Unauthorized'))
    }

    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
    reply.hijack()
    await buildGatewayServer(gw, resolved.caller).connect(transport as Parameters<Server['connect']>[0])
    await transport.handleRequest(request.raw, reply.raw, request.body)
  })
}
