import type { McpAuthContext, McpManagementApi, AccessToken, Permission, RouterConfig } from '@routerly/shared'
import type { McpDispatch } from '../modules/mcp/management-client.js'

/** For the tools that read the files directly: reaching the management API is a test failure. */
export const noApi: McpManagementApi = {
  request: async () => { throw new Error('the management API is not available in this test') },
}
export const noDispatch: McpDispatch = async () => { throw new Error('the management API is not available in this test') }

/** For the tests that call `list_routers` through the server: GET /api/routers answers an empty list. */
export const routersDispatch: McpDispatch = async () => ({ statusCode: 200, payload: '[]' })

export const TEST_MCP_ROUTER = {
  id: 'proj-1',
  name: 'Alpha',
  models: [{ modelId: 'openai/gpt-4o' }],
} as RouterConfig

export const TEST_MCP_TOKEN: AccessToken = {
  id: 'mcp-tok-1',
  name: 'laptop',
  audience: 'mcp',
  tokenHash: 'a'.repeat(64),
  tokenSnippet: 'sk-rt-mcp-abc',
  createdAt: '2026-01-01T00:00:00.000Z',
}

/**
 * Build the auth context every MCP tool and transport handler receives. Defaults
 * to a single accessible router and the permissions of every built-in tool, so a
 * test only spells out what it is actually about (a narrower permission set, more
 * routers, none at all).
 */
export function mcpAuthContext(overrides: Partial<McpAuthContext> = {}): McpAuthContext {
  const context: McpAuthContext = {
    user: { id: 'user-1', email: 'dev@routerly.ai', roleId: 'admin' },
    permissions: [
      'model:read',
      'router:read',
      'router:write',
      'report:read',
      'token:write',
      'profiles:read',
    ] as Permission[],
    routers: [TEST_MCP_ROUTER],
    token: TEST_MCP_TOKEN,
    ...overrides,
  }
  // Scoped to those permissions unless the test brings its own token: write tools need a scope.
  return overrides.token ? context : { ...context, token: { ...TEST_MCP_TOKEN, permissions: context.permissions } }
}
