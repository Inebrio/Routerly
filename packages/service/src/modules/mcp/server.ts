import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import type { McpAuthContext, McpToolResult } from '@routerly/shared'
import { toolAccess } from './access.js'
import { createManagementClient, type McpDispatch } from './management-client.js'
import type { McpToolRegistry } from './registry.js'
import { logAudit } from '../audit/logger.js'
import { appendActivity } from '../usage/activity.js'

/**
 * Bridge the SDK's generic (OAuth-shaped) `AuthInfo` into our user-scoped
 * `McpAuthContext`. The transports (HTTP, stdio) own real auth: they resolve the
 * user's MCP token, then set the incoming request's `auth` field to
 *
 *   req.auth = {
 *     token: <raw mcp-token string>,
 *     clientId: user.id,
 *     scopes: <the user's permissions>,
 *     extra: { mcpContext: <McpAuthContext> },
 *   }
 *
 * before handing off to the transport. The SDK forwards that `AuthInfo` verbatim
 * to every request handler as `extra.authInfo`, so `authInfo.extra.mcpContext`
 * arrives populated exactly as this function reads it. `scopes` carries the same
 * permission list, in the SDK-standard field, for transports and SDK middleware
 * that inspect it.
 */
function toAuthContext(authInfo: AuthInfo | undefined): McpAuthContext {
  const context = authInfo?.extra?.['mcpContext']
  if (!context) {
    throw new McpError(ErrorCode.InvalidRequest, 'Missing MCP auth context')
  }
  return context as McpAuthContext
}

/**
 * Build the shared low-level MCP `Server` both transports reuse. The `Server`
 * class (not the high-level `McpServer`) is deliberate: our tool list is dynamic,
 * driven by the registry, which the high-level API does not model well.
 *
 * `dispatch` is how tools reach the management API in-process (see management-client.ts).
 */
export function buildMcpServer(registry: McpToolRegistry, dispatch: McpDispatch): Server {
  const server = new Server(
    { name: 'routerly', version: '0.6.1' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const authCtx = toAuthContext(extra.authInfo)
    const tools = registry
      .ordered()
      .filter((tool) => toolAccess(tool, authCtx).status === 'ok')
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as { type: 'object' },
      }))
    return { tools }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const authCtx = toAuthContext(extra.authInfo)
    const name = request.params.name
    const startedAt = Date.now()
    // Activity log (ROUT-563): who called which tool, how it ended. Never the arguments.
    // Fire-and-forget: a failing log must not change the tool call.
    const args = (request.params.arguments ?? {}) as { routerId?: unknown; modelId?: unknown }
    const record = (outcome: 'success' | 'error' | 'blocked', errorMessage?: string) => {
      void appendActivity({
        kind: 'mcp',
        outcome,
        durationMs: Date.now() - startedAt,
        name,
        userId: authCtx.user.id,
        ...(typeof args.routerId === 'string' ? { routerId: args.routerId } : {}),
        ...(errorMessage ? { errorMessage: errorMessage.slice(0, 200) } : {}),
      }).catch(() => {})
    }
    const tool = registry.get(name)
    if (!tool) {
      record('error', `Unknown tool: ${name}`)
      return errorResult(`Unknown tool: ${name}`)
    }

    // A tool the caller cannot list is a tool the caller cannot call: the same
    // rule gates both, so an under-permissioned client can never reach a
    // handler by guessing the tool name. Every refusal is audited.
    const auditCall = (result: 'success' | 'forbidden', details: Record<string, unknown>) =>
      logAudit({
        userId: authCtx.user.id,
        email: authCtx.user.email,
        endpoint: `MCP tools/call ${name}`,
        action: `mcp:${name}`,
        result,
        details,
      })
    const target = { routerId: args.routerId, modelId: args.modelId }
    const access = toolAccess(tool, authCtx)
    if (access.status !== 'ok') {
      await auditCall('forbidden', { ...target, permission: tool.permission, reason: access.status })
      record('blocked', `Permission denied: ${tool.permission}`)
      return errorResult(access.message)
    }

    // McpToolResult ({ content, isError? }) is structurally a CallToolResult.
    let result: CallToolResult
    try {
      const api = createManagementClient(dispatch, authCtx, { allowWrite: tool.scope === 'write' })
      result = (await tool.handler(request.params.arguments ?? {}, authCtx, api)) as CallToolResult
    } catch (err) {
      record('error', 'Tool failed')
      throw err
    }
    record(result.isError ? 'error' : 'success', result.isError ? (result.content[0] as { text?: string } | undefined)?.text : undefined)
    if (tool.scope === 'write' && !result.isError) {
      // Write tools never return the raw token; details carry only the ids and the tool's own result.
      let outcome: unknown
      try {
        outcome = JSON.parse((result.content[0] as { text: string }).text)
      } catch { /* non-JSON result: audit the target only */ }
      await auditCall('success', { ...target, ...(outcome && typeof outcome === 'object' ? { result: tool.auditResult?.(outcome) ?? outcome } : {}) })
    }
    return result
  })

  return server
}

/** Tool-execution-level error result (isError: true), not a protocol-level throw. */
function errorResult(text: string): McpToolResult & CallToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}
