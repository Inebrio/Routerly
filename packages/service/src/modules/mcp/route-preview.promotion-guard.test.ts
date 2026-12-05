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

const model = (id: string, perMillion: number): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: perMillion, outputPerMillion: perMillion },
})
const router: RouterConfig = { id: 'guard-r', name: 'Guarded', tokens: [], members: [], models: [{ modelId: 'p/cheap' }, { modelId: 'p/dear' }], policies: [], inhibitCostlierModels: true }

/** Calls route_preview through the real MCP server and the real routing. */
async function preview(permissions: Permission[], over: Partial<RouterConfig> = {}, cheap: Partial<ModelConfig> & { enabled?: boolean } = {}) {
  const target: RouterConfig = { ...router, ...over }
  const { instances, connections } = splitModelsIntoInstancesConnections([{ ...model('p/cheap', 1), ...cheap }, model('p/dear', 9)])
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [target])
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
  const context: McpAuthContext = mcpAuthContext({ permissions, routers: [target] })
  transport.onmessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'route_preview', arguments: { model: 'p/cheap', messages: [{ role: 'user', content: 'hi' }] } } },
    { authInfo: { token: 'sk-rt-mcp-secret', clientId: context.user.id, scopes: permissions, extra: { mcpContext: context } } },
  )
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 5000 })
  return sent[0].result as { isError?: boolean; content: { text: string }[] }
}

describe('route_preview and the price ceiling (ROUT-1067)', () => {
  it('with router:read, leaves out the costlier model and returns the trace entry', async () => {
    const result = await preview(['router:read'])
    expect(result.isError).toBeUndefined()
    const body = JSON.parse(result.content[0]!.text)
    expect(body.models.map((m: { model: string }) => m.model)).toEqual(['p/cheap'])
    expect(body.trace.find((e: { message: string }) => e.message === 'router:promotion-guard').details)
      .toMatchObject({ requested: 'p/cheap', ceiling: 1, excluded: [{ model: 'p/dear', price: 9 }] })
    // ROUT-1070: the same facts as a field of their own.
    expect(body.promotionGuard).toMatchObject({ requested: 'p/cheap', ceiling: 1, excluded: [{ model: 'p/dear', price: 9 }] })
  })

  it('has no promotionGuard when the router does not inhibit costlier models', async () => {
    const body = JSON.parse((await preview(['router:read'], { inhibitCostlierModels: false })).content[0]!.text)
    expect(body.models).toHaveLength(2)
    expect(body).not.toHaveProperty('promotionGuard')
  })

  it('when every candidate costs more than the requested model, says so instead of failing', async () => {
    const result = await preview(['router:read'], {}, { enabled: false })
    expect(result.isError).toBeUndefined()
    const body = JSON.parse(result.content[0]!.text)
    expect(body.models).toEqual([])
    expect(body.refused).toContain('costlier_excluded')
    expect(body.promotionGuard.excluded).toEqual([{ model: 'p/dear', price: 9 }])
  })

  it('without router:read, is denied', async () => {
    const result = await preview(['report:read'])
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('router:read')
  })
})
