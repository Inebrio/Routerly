import { describe, it, expect, vi } from 'vitest'
import type { McpAuthContext, ModelConfig, Permission, RouterConfig } from '@routerly/shared'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}) }))

import { ServiceContainer, EventBus, type Token } from '../../core/index.js'
import { MCP_TOOLS, CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE } from '../../core/tokens.js'
import { writeConfig } from '../config/loader.js'
import { routeRequest } from '../routing/router.js'
import { mcpAuthContext, noDispatch } from '../../test-support/mcp-auth.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { mcpModule } from './index.js'
import { buildMcpServer } from './server.js'

const model = (id: string): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 },
})
// The decision model of the policy does not exist: the policy abstains with `unavailable` and calls no provider.
const router: RouterConfig = {
  id: 'abstain-r', name: 'Abstaining', tokens: [], members: [], models: [{ modelId: 'p/a' }, { modelId: 'p/b' }],
  policies: [{ type: 'decision', enabled: true, config: { model: 'p/missing', mode: 'models' } }],
}

/** Calls route_preview through the real MCP server and the real routing. */
async function preview(permissions: Permission[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections([model('p/a'), model('p/b')])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [router])
  const rt = { container: new ServiceContainer(), events: new EventBus() }
  await mcpModule.register(rt)
  const others: Token<unknown>[] = [CATALOG, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE]
  for (const t of others) rt.container.register(t, {} as never)
  rt.container.register(ROUTER, { routeRequest })
  await mcpModule.start?.(rt)
  const server = buildMcpServer(rt.container.resolve(MCP_TOOLS), noDispatch)
  const sent: any[] = []
  const transport: any = { async start() {}, async send(m: unknown) { sent.push(m) }, async close() {} }
  await server.connect(transport)
  const context: McpAuthContext = mcpAuthContext({ permissions, routers: [router] })
  transport.onmessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'route_preview', arguments: { model: 'routerly/ada', messages: [{ role: 'user', content: 'hi' }] } } },
    { authInfo: { token: 'sk-rt-mcp-secret', clientId: context.user.id, scopes: permissions, extra: { mcpContext: context } } },
  )
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 5000 })
  return sent[0].result as { isError?: boolean; content: { text: string }[] }
}

describe('route_preview and a decision policy abstention (ROUT-995)', () => {
  it('with router:read, the trace scores no candidate and carries the reason code for each', async () => {
    const result = await preview(['router:read'])
    expect(result.isError).toBeUndefined()
    const body = JSON.parse(result.content[0]!.text)
    expect(body.models.map((m: { model: string }) => m.model).sort()).toEqual(['p/a', 'p/b'])
    const entry = body.trace.find((e: { message: string }) => e.message === 'policy:result:decision')
    expect(entry.details.routing).toEqual([])
    expect(entry.details.unscored).toEqual([{ model: 'p/a', reason: 'unavailable' }, { model: 'p/b', reason: 'unavailable' }])
  })

  it('without router:read, is denied', async () => {
    const result = await preview(['report:read'])
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('router:read')
  })
})
