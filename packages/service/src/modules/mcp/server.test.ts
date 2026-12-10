import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { McpAuthContext, Permission } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  updateConfig: vi.fn(),
}))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { logAudit } from '../audit/logger.js'
import { ServiceContainer, EventBus, type Token } from '../../core/index.js'
import {
  MCP_TOOLS,
  CATALOG,
  ROUTER,
  USAGE_TRACKER,
  BUDGET,
  OBSERVABILITY,
  CONFIG_STORE,
} from '../../core/tokens.js'
import { mcpAuthContext, routersDispatch, TEST_MCP_TOKEN } from '../../test-support/mcp-auth.js'
import { mcpModule } from './index.js'
import { buildMcpServer } from './server.js'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn() }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn(async () => {}) }))
import { appendActivity } from '../usage/activity.js'
const mockAppend = vi.mocked(appendActivity)
const mockLogAudit = vi.mocked(logAudit)
const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)

/** Populate a container with every service token, then build the full registry. */
async function fullRegistry() {
  const rt = { container: new ServiceContainer(), events: new EventBus() }
  await mcpModule.register(rt)
  const tokens: Token<unknown>[] = [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE]
  for (const t of tokens) {
    rt.container.register(t, {} as never)
  }
  await mcpModule.start?.(rt)
  return { container: rt.container, registry: rt.container.resolve(MCP_TOOLS) }
}

/** Minimal in-memory transport implementing the SDK's Transport shape. */
function makeFakeTransport() {
  const sent: any[] = []
  const transport: any = {
    async start() {},
    async send(message: any) {
      sent.push(message)
    },
    async close() {},
  }
  return { transport, sent }
}

function authInfo(context: McpAuthContext) {
  return {
    token: 'sk-rt-mcp-secret',
    clientId: context.user.id,
    scopes: context.permissions,
    extra: { mcpContext: context },
  }
}

/** Response delivery is async across several microtask hops; poll for it. */
async function waitForSend(sent: any[], timeoutMs = 1000) {
  const start = Date.now()
  while (sent.length === 0) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for response')
    await new Promise((r) => setTimeout(r, 0))
  }
  return sent[sent.length - 1]
}

async function request(permissions: Permission[], method: string, params: unknown = {}, dispatch = routersDispatch) {
  const { registry } = await fullRegistry()
  const server = buildMcpServer(registry, dispatch)
  const { transport, sent } = makeFakeTransport()
  await server.connect(transport)
  transport.onmessage(
    { jsonrpc: '2.0', id: 1, method, params },
    { authInfo: authInfo(mcpAuthContext({ permissions })) },
  )
  return waitForSend(sent)
}

beforeEach(() => {
  mockReadConfig.mockReset()
  mockWriteConfig.mockReset()
  mockLogAudit.mockReset()
  mockAppend.mockReset()
  mockAppend.mockResolvedValue(undefined)
  mockWriteConfig.mockResolvedValue(undefined as never)
  vi.mocked(updateConfig).mockImplementation((async (key: never, mutate: (c: unknown) => unknown) => {
    const cur = await mockReadConfig(key)
    const next = await mutate(cur)
    if (next !== cur) await mockWriteConfig(key, next as never)
    return next
  }) as never)
})

describe('buildMcpServer tools/list', () => {
  it('hides tools whose permission the token owner lacks', async () => {
    const res = await request(['router:read'], 'tools/list')
    const names = res.result.tools.map((t: any) => t.name)
    expect(names).toContain('list_routers')
    expect(names).not.toContain('create_router_token')
    expect(names).not.toContain('update_router_config')
    expect(names).not.toContain('list_models')
  })

  it('exposes the write tools once their permissions are held', async () => {
    const res = await request(['token:write', 'router:write'], 'tools/list')
    const names = res.result.tools.map((t: any) => t.name)
    expect(names).toContain('create_router_token')
    expect(names).toContain('update_router_config')
    expect(names).not.toContain('toggle_model')
  })

  it('get_metrics_snapshot (fallback counts included) is listed and callable only with report:read (ROUT-1063)', async () => {
    const withRead = await request(['report:read'], 'tools/list')
    expect(withRead.result.tools.map((t: any) => t.name)).toContain('get_metrics_snapshot')
    const withoutRead = await request(['router:read'], 'tools/list')
    expect(withoutRead.result.tools.map((t: any) => t.name)).not.toContain('get_metrics_snapshot')
    const refused = await request(['router:read'], 'tools/call', { name: 'get_metrics_snapshot', arguments: {} })
    expect(JSON.stringify(refused.result)).toContain('Permission denied: report:read')
  })

  it('get_usage_summary (cacheQuota included) is listed and callable only with report:read (ROUT-1260)', async () => {
    expect((await request(['report:read'], 'tools/list')).result.tools.map((t: any) => t.name)).toContain('get_usage_summary')
    expect((await request(['router:read'], 'tools/list')).result.tools.map((t: any) => t.name)).not.toContain('get_usage_summary')
    const refused = await request(['router:read'], 'tools/call', { name: 'get_usage_summary', arguments: {} })
    expect(JSON.stringify(refused.result)).toContain('Permission denied: report:read')
  })

  it('get_call (fixed-effort reason in the summary) is refused without report:read (ROUT-1251)', async () => {
    expect((await request(['router:read'], 'tools/list')).result.tools.map((t: any) => t.name)).not.toContain('get_call')
    const refused = await request(['router:read'], 'tools/call', { name: 'get_call', arguments: { id: 'c1' } })
    expect(JSON.stringify(refused.result)).toContain('Permission denied: report:read')
  })

  it('lists and runs the experiment tools only with experiments:read (ROUT-1224)', async () => {
    const viewer = ['router:read', 'model:read', 'report:read', 'settings:read', 'token:read', 'audit:read', 'experiments:read'] as Permission[]
    const listed = (await request(viewer, 'tools/list')).result.tools.map((t: any) => t.name)
    expect(listed).toEqual(expect.arrayContaining(['list_experiments', 'get_experiment_metrics']))
    const custom = ['router:read', 'report:read'] as Permission[]
    const hidden = (await request(custom, 'tools/list')).result.tools.map((t: any) => t.name)
    expect(hidden).not.toContain('list_experiments')
    expect(hidden).not.toContain('get_experiment_metrics')
    for (const name of ['list_experiments', 'get_experiment_metrics']) {
      const refused = await request(custom, 'tools/call', { name, arguments: { id: 'e1' } })
      expect(JSON.stringify(refused.result)).toContain(`Permission denied: experiments:read is required to call ${name}.`)
    }
  })

  it('lists nothing for a token owner with no matching permission', async () => {
    const res = await request(['user:read'], 'tools/list')
    expect(res.result.tools).toEqual([])
  })
})

describe('buildMcpServer tools/call', () => {
  it('rejects a tool the caller has no permission for and performs no write', async () => {
    const res = await request(['router:read'], 'tools/call', {
      name: 'update_router_config',
      arguments: { quotaPriority: true },
    })
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('router:write')
    expect(mockWriteConfig).not.toHaveBeenCalled()
    expect(mockReadConfig).not.toHaveBeenCalled()
  })

  it('lists get_usage_summary (cached input tokens included) only for report:read', async () => {
    const held = (await request(['report:read'], 'tools/list')).result.tools.map((t: any) => t.name)
    expect(held).toContain('get_usage_summary')
    const lacking = (await request(['router:read'], 'tools/list')).result.tools.map((t: any) => t.name)
    expect(lacking).not.toContain('get_usage_summary')
    const refused = await request(['router:read'], 'tools/call', { name: 'get_usage_summary', arguments: {} })
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0].text).toContain('report:read')
  })

  it('lists get_call only for report:read and refuses the call without it (ROUT-1103)', async () => {
    expect((await request(['report:read'], 'tools/list')).result.tools.map((t: any) => t.name)).toContain('get_call')
    expect((await request(['router:read'], 'tools/list')).result.tools.map((t: any) => t.name)).not.toContain('get_call')
    const refused = await request(['router:read'], 'tools/call', { name: 'get_call', arguments: { id: 'x' } })
    expect(refused.result.isError).toBe(true)
    expect(refused.result.content[0].text).toContain('report:read')
    // The refusal carries no field of the summary (ROUT-1297).
    expect(JSON.stringify(refused.result)).not.toMatch(/totalMs|tokensPerSec|requestTotalUsd/)
  })

  it('returns an isError result for an unknown tool, not a thrown rejection', async () => {
    const res = await request(['router:read'], 'tools/call', { name: 'no_such_tool', arguments: {} })
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('no_such_tool')
  })

  it('get_router answers a caller with router:read (ROUT-1075)', async () => {
    const res = await request(['router:read'], 'tools/call', { name: 'get_router', arguments: {} })
    expect(res.result.isError).toBeUndefined()
    expect(JSON.parse(res.result.content[0].text)).toMatchObject({ name: 'Alpha', keepModelInToolLoop: false })
  })

  it('get_router is hidden and refused without router:read, and reads no config (ROUT-1075)', async () => {
    const listed = await request(['router:write', 'report:read'], 'tools/list')
    expect(listed.result.tools.map((t: any) => t.name)).not.toContain('get_router')
    const res = await request(['router:write', 'report:read'], 'tools/call', { name: 'get_router', arguments: {} })
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('router:read')
    expect(mockReadConfig).not.toHaveBeenCalled()
  })

  it('round-trips a read tool through the transport', async () => {
    const res = await request(['router:read'], 'tools/call', { name: 'list_routers', arguments: {} })
    expect(res.result.isError).toBeUndefined()
    expect(res.result.content[0].type).toBe('text')
    expect(res.result.content[0].text).toContain('Alpha')
  })

  it('returns a JSON-RPC error (not a result) when the auth context is missing', async () => {
    const { registry } = await fullRegistry()
    const server = buildMcpServer(registry, routersDispatch)
    const { transport, sent } = makeFakeTransport()
    await server.connect(transport)
    // No authInfo on the second argument: toAuthContext must throw an McpError,
    // which the SDK turns into a JSON-RPC error response, not a transport crash.
    transport.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, {})
    const res = await waitForSend(sent)
    expect(res.error).toBeDefined()
    expect(res.result).toBeUndefined()
    expect(res.error.message).toContain('Missing MCP auth context')
  })
})

describe('buildMcpServer write-tool audit', () => {
  const router = { id: 'proj-1', name: 'Alpha', models: [{ modelId: 'openai/gpt-4o' }] }

  it('audits a successful create_router_token with ids and no raw token', async () => {
    mockReadConfig.mockResolvedValue([{ ...router }] as never)
    const raw = 'sk-rt-' + 'a'.repeat(64)
    const created = { token: raw, tokenInfo: { id: 't-1', tokenSnippet: raw.slice(0, 10), createdAt: '2026-12-09T00:00:00.000Z' } }
    const dispatch = (async () => ({ statusCode: 200, payload: JSON.stringify(created) })) as never
    const res = await request(['token:write'], 'tools/call', { name: 'create_router_token', arguments: {} }, dispatch)
    expect(res.result.isError).toBeUndefined()
    const entry = mockLogAudit.mock.calls[0]![0]
    expect(entry).toMatchObject({ userId: 'user-1', email: 'dev@routerly.ai', action: 'mcp:create_router_token', result: 'success' })
    expect((entry.details as any).result.id).toBeTruthy()
    // Raw token = 64 random hex chars; the snippet only keeps a short prefix.
    expect(JSON.stringify(entry)).not.toMatch(/[0-9a-f]{64}/)
    expect(JSON.stringify(entry)).not.toMatch(/"token":/)
  })

  it('update_router_config sends only the given fields to PUT /api/routers/:id, answers the router view and audits the call (ROUT-1235)', async () => {
    mockReadConfig.mockResolvedValue([router] as never)
    const calls: Array<{ method: string; url: string; payload?: unknown }> = []
    const saved = { id: 'proj-1', name: 'Alpha', quotaPriority: true, allowCacheRewrites: true, allowCostlierModels: false, changeId: 'audit-1' }
    const dispatch = (async (o: { method: string; url: string; payload?: unknown }) => { calls.push(o); return { statusCode: 200, payload: JSON.stringify(saved) } }) as never
    const { registry } = await fullRegistry()
    const server = buildMcpServer(registry, dispatch)
    const { transport, sent } = makeFakeTransport()
    await server.connect(transport)
    transport.onmessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_router_config', arguments: { routerId: 'proj-1', quotaPriority: true } } },
      { authInfo: authInfo(mcpAuthContext({ permissions: ['router:write'] })) },
    )
    const res = await waitForSend(sent)
    expect(res.result.isError).toBeUndefined()
    expect(JSON.parse(res.result.content[0].text)).toEqual({ router: { id: 'proj-1', name: 'Alpha', quotaPriority: true }, warnings: [], changeId: 'audit-1', notices: [] })
    expect(calls).toEqual([expect.objectContaining({ method: 'PUT', url: '/api/routers/proj-1', payload: { quotaPriority: true } })])
    expect(mockWriteConfig).not.toHaveBeenCalled()
    expect(mockLogAudit.mock.calls.at(-1)![0]).toMatchObject({ action: 'mcp:update_router_config', result: 'success', details: { routerId: 'proj-1' } })
  })

  it('reorder_router_models sends the new order to PUT /api/routers/:id and audits the call (ROUT-1116, ROUT-1206)', async () => {
    const rows = [{ modelId: 'openai/gpt-4o', enabled: false }, { modelId: 'anthropic/claude', prompt: 'p' }]
    mockReadConfig.mockResolvedValue([{ ...router, models: rows }] as never)
    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    const dispatch = (async (o: { method: string; url: string; body?: unknown }) => { calls.push(o); return { statusCode: 200, payload: '{}' } }) as never
    const { registry } = await fullRegistry()
    const server = buildMcpServer(registry, dispatch)
    const { transport, sent } = makeFakeTransport()
    await server.connect(transport)
    transport.onmessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'reorder_router_models', arguments: { routerId: 'proj-1', modelIds: ['anthropic/claude', 'openai/gpt-4o'] } } },
      { authInfo: authInfo(mcpAuthContext({ permissions: ['router:write'] })) },
    )
    const res = await waitForSend(sent)
    expect(res.result.isError).toBeUndefined()
    expect(JSON.parse(res.result.content[0].text).models).toEqual([
      { modelId: 'anthropic/claude', prompt: 'p' },
      { modelId: 'openai/gpt-4o' },
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/api/routers/proj-1', payload: { models: [{ modelId: 'anthropic/claude', prompt: 'p' }, { modelId: 'openai/gpt-4o' }] } })
    expect(mockWriteConfig).not.toHaveBeenCalled()
    expect(mockLogAudit.mock.calls.at(-1)![0]).toMatchObject({ action: 'mcp:reorder_router_models', result: 'success' })
  })

  it('reorder_router_models refuses a list that is not a permutation and writes nothing', async () => {
    mockReadConfig.mockResolvedValue([{ ...router, models: [{ modelId: 'a' }, { modelId: 'b' }] }] as never)
    const res = await request(['router:write'], 'tools/call', {
      name: 'reorder_router_models',
      arguments: { routerId: 'proj-1', modelIds: ['a', 'a'] },
    })
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('Nothing was changed')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('reorder_router_models is refused without router:write, and the tool is not listed', async () => {
    const list = await request(['router:read'], 'tools/list')
    expect(list.result.tools.map((t: any) => t.name)).not.toContain('reorder_router_models')
    const res = await request(['router:read'], 'tools/call', {
      name: 'reorder_router_models',
      arguments: { modelIds: ['a'] },
    })
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('router:write')
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('audits a permission refusal on a write tool as forbidden', async () => {
    await request(['router:read'], 'tools/call', { name: 'update_router_config', arguments: { quotaPriority: true } })
    expect(mockLogAudit.mock.calls[0]![0]).toMatchObject({ action: 'mcp:update_router_config', result: 'forbidden' })
  })

  it('refuses a write tool to an unscoped token, says how to fix it and audits why', async () => {
    const { registry } = await fullRegistry()
    const server = buildMcpServer(registry, routersDispatch)
    const { transport, sent } = makeFakeTransport()
    await server.connect(transport)
    transport.onmessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_router_token', arguments: {} } },
      { authInfo: authInfo(mcpAuthContext({ permissions: ['token:write'], token: TEST_MCP_TOKEN })) },
    )
    const res = await waitForSend(sent)
    expect(res.result.isError).toBe(true)
    expect(res.result.content[0].text).toContain('no explicit permission scope')
    expect(res.result.content[0].text).toContain('--for mcp --scope token:write')
    expect(mockWriteConfig).not.toHaveBeenCalled()
    expect(mockLogAudit.mock.calls[0]![0]).toMatchObject({ result: 'forbidden', details: { reason: 'needs_scope', permission: 'token:write' } })
  })

  it('audits a refused read tool too', async () => {
    await request(['audit:read'], 'tools/call', { name: 'list_routers', arguments: {} })
    expect(mockLogAudit.mock.calls[0]![0]).toMatchObject({ action: 'mcp:list_routers', result: 'forbidden', details: { reason: 'no_permission' } })
  })

  it('does not audit read tools', async () => {
    await request(['router:read'], 'tools/call', { name: 'list_routers', arguments: {} })
    expect(mockLogAudit).not.toHaveBeenCalled()
  })
})

describe('buildMcpServer activity log (ROUT-563)', () => {
  it('records a successful tool call with user and tool name, never the arguments', async () => {
    await request(['router:read'], 'tools/call', { name: 'list_routers', arguments: { routerId: 'proj-1', secretish: 'do-not-log' } })
    expect(mockAppend).toHaveBeenCalledTimes(1)
    const event = mockAppend.mock.calls[0]![0]
    expect(event).toMatchObject({ kind: 'mcp', outcome: 'success', name: 'list_routers', userId: 'user-1', routerId: 'proj-1' })
    expect(typeof event.durationMs).toBe('number')
    expect(JSON.stringify(event)).not.toContain('do-not-log')
  })

  it('omits routerId when the argument is not a string', async () => {
    await request(['router:read'], 'tools/call', { name: 'list_routers', arguments: { routerId: 42 } })
    expect(mockAppend.mock.calls[0]![0]).not.toHaveProperty('routerId')
  })

  it('records a permission refusal as blocked', async () => {
    await request(['router:read'], 'tools/call', { name: 'update_router_config', arguments: { quotaPriority: true } })
    expect(mockAppend.mock.calls[0]![0]).toMatchObject({ kind: 'mcp', outcome: 'blocked', name: 'update_router_config', userId: 'user-1' })
  })

  it('records an unknown tool as error', async () => {
    await request(['router:read'], 'tools/call', { name: 'no_such_tool', arguments: {} })
    expect(mockAppend.mock.calls[0]![0]).toMatchObject({ outcome: 'error', name: 'no_such_tool' })
  })

  it('records a tool that returns isError as error', async () => {
    mockReadConfig.mockResolvedValue([] as never)
    const res = await request(['router:write'], 'tools/call', { name: 'update_router_config', arguments: { routerId: 'nope', quotaPriority: true } })
    expect(res.result.isError).toBe(true)
    expect(mockAppend.mock.calls[0]![0]).toMatchObject({ outcome: 'error', name: 'update_router_config', routerId: 'nope' })
  })

  it('does not record tools/list', async () => {
    await request(['router:read'], 'tools/list')
    expect(mockAppend).not.toHaveBeenCalled()
  })

  it('a failing activity log does not change the tool result', async () => {
    mockAppend.mockRejectedValue(new Error('disk full'))
    const res = await request(['router:read'], 'tools/call', { name: 'list_routers', arguments: {} })
    expect(res.result.isError).toBeUndefined()
    expect(res.result.content[0].text).toContain('Alpha')
  })
})
