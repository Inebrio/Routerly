import type { McpAuthContext, McpTool, McpToolAccessKind, Permission } from '@routerly/shared'

/** The permissions that open a tool: its own, or one of the alternatives. */
export const toolPermissions = (tool: Pick<McpTool, 'permission' | 'alsoAllowed'>): Permission[] =>
  [tool.permission, ...(tool.alsoAllowed ?? [])]

export const toolAccessKind = (tool: Pick<McpTool, 'scope'>): McpToolAccessKind =>
  tool.scope === 'write' ? 'scoped-token' : 'every-token'

export type ToolAccess = { status: 'ok' } | { status: 'no_permission' | 'needs_scope'; message: string }

const howToScope = (name: string, permission: Permission) =>
  `Create an MCP token that includes ${permission} (dashboard: Profile > Access tokens > New token; CLI: routerly token create <name> --for mcp --scope ${permission})`

/**
 * The one rule behind tools/list, tools/call and the effective list of a token: the caller needs one
 * of the tool's permissions (token scope ∩ owner's role), and a tool that changes configuration also
 * needs that permission named in the token's own scope. Unscoped tokens that predate the rule keep
 * the tools listed in `legacyWriteTools`.
 */
export function toolAccess(tool: McpTool, authCtx: Pick<McpAuthContext, 'permissions' | 'token'>): ToolAccess {
  const held = toolPermissions(tool).find((p) => authCtx.permissions.includes(p))
  const scope = authCtx.token.permissions
  if (!held) {
    const base = `Permission denied: ${tool.permission} is required to call ${tool.name}.`
    const outOfScope = scope !== undefined && tool.scope === 'write'
    return { status: 'no_permission', message: outOfScope ? `${base} ${howToScope(tool.name, tool.permission)}` : base }
  }
  if (tool.scope !== 'write' || scope !== undefined || authCtx.token.legacyWriteTools?.includes(tool.name)) {
    // A scoped token's permissions are already scope ∩ role, so `held` is in its scope.
    return { status: 'ok' }
  }
  return {
    status: 'needs_scope',
    message: `Permission denied: ${tool.name} changes configuration and this token has no explicit permission scope. ${howToScope(tool.name, held)}`,
  }
}
