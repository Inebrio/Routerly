import { describe, it, expect } from 'vitest'
import type { RouterConfig } from '@routerly/shared'
import { initConfigDirs, readConfig, writeConfig } from '../../config/loader.js'
import { createRouterTokenTool } from './write.js'
import { mcpAuthContext, noApi } from '../../../test-support/mcp-auth.js'

// Real-filesystem proof (ROUT-364): concurrent write tools must not lose updates.
describe('MCP write tools - concurrent calls', () => {
  it('two concurrent create_router_token calls keep both tokens', async () => {
    await initConfigDirs()
    const router = { id: 'r2', name: 'R2', models: [], tokens: [] } as unknown as RouterConfig
    await writeConfig('routers', [router])
    const ctx = mcpAuthContext({ routers: [router] })

    await Promise.all([
      createRouterTokenTool.handler({}, ctx, noApi),
      createRouterTokenTool.handler({}, ctx, noApi),
    ])

    expect((await readConfig('routers'))[0]!.tokens).toHaveLength(2)
  })
})
