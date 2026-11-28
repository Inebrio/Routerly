import type { McpAuthContext } from '@routerly/shared'
import { accessibleRouters, authenticateToken, recordTokenUse } from '../tokens/tokens.js'

/**
 * Turn a raw MCP token into the auth context every tool runs with, or an error
 * message the transport reports as 401. Shared by both transports so HTTP and
 * stdio authenticate identically, and by the same resolver the management API
 * uses (modules/tokens).
 *
 * The use is audited and lastUsedAt updated fire-and-forget: a write failure
 * must never fail an otherwise valid MCP call.
 */
export async function buildAuthContext(
  raw: string,
): Promise<{ context: McpAuthContext } | { error: string }> {
  const auth = await authenticateToken(raw, 'mcp')
  if (!auth.ok) return { error: auth.reason === 'expired' ? 'MCP token expired.' : auth.reason === 'suspended' ? 'Account suspended.' : 'Invalid MCP token.' }

  const { user, token, permissions } = auth
  const routers = await accessibleRouters(user)
  void recordTokenUse('MCP /mcp', user, token)

  return {
    context: {
      user: { id: user.id, email: user.email, roleId: user.roleId },
      permissions,
      routers,
      token,
    },
  }
}
