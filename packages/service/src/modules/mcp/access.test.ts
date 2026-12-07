import { describe, it, expect } from 'vitest'
import type { McpTool, Permission } from '@routerly/shared'
import { toolAccess, toolAccessKind } from './access.js'
import { TEST_MCP_TOKEN } from '../../test-support/mcp-auth.js'

const tool = (over: Partial<McpTool>): McpTool => ({
  name: 'create_router_token', description: '', inputSchema: {}, scope: 'write', permission: 'token:write',
  handler: async () => ({ content: [] }), ...over,
})
const ctx = (permissions: Permission[], token: { permissions?: Permission[]; legacyWriteTools?: string[] } = {}) =>
  ({ permissions, token: { ...TEST_MCP_TOKEN, ...token } })

describe('toolAccess', () => {
  it('opens a read tool to any token whose permissions hold it, scoped or not', () => {
    const read = tool({ scope: 'read', permission: 'router:read' })
    expect(toolAccess(read, ctx(['router:read'])).status).toBe('ok')
    expect(toolAccess(read, ctx(['router:read'], { permissions: ['router:read'] })).status).toBe('ok')
    expect(toolAccess(read, ctx([])).status).toBe('no_permission')
  })

  it('accepts one of the alternative permissions', () => {
    const read = tool({ scope: 'read', permission: 'router:read', alsoAllowed: ['router:write'] })
    expect(toolAccess(read, ctx(['router:write'])).status).toBe('ok')
  })

  it('needs an explicit scope for a write tool', () => {
    expect(toolAccess(tool({}), ctx(['token:write'])).status).toBe('needs_scope')
    expect(toolAccess(tool({}), ctx(['token:write'], { permissions: ['token:write'] })).status).toBe('ok')
  })

  it('keeps a legacy tool only while the owner holds the permission', () => {
    const legacy = { legacyWriteTools: ['create_router_token'] }
    expect(toolAccess(tool({}), ctx(['token:write'], legacy)).status).toBe('ok')
    expect(toolAccess(tool({}), ctx([], legacy)).status).toBe('no_permission')
    expect(toolAccess(tool({ name: 'update_router_config', permission: 'router:write' }), ctx(['router:write'], legacy)).status).toBe('needs_scope')
  })

  it('tells a scoped token without the permission how to get it', () => {
    const r = toolAccess(tool({}), ctx([], { permissions: ['router:read'] }))
    expect(r).toMatchObject({ status: 'no_permission' })
    expect('message' in r && r.message).toContain('--scope token:write')
  })

  it('names who can use a tool', () => {
    expect(toolAccessKind(tool({}))).toBe('scoped-token')
    expect(toolAccessKind(tool({ scope: 'read' }))).toBe('every-token')
  })
})
