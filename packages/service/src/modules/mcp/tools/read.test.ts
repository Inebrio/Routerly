import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { McpManagementApi, ModelConfig, RouterConfig } from '@routerly/shared'

vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(),
}))
vi.mock('../../routing/router.js', () => ({
  routeRequest: vi.fn(),
}))
vi.mock('../../routing/orchestrate.js', () => ({
  scoreOrchestratorCandidates: vi.fn(),
}))
vi.mock('../../usage/usageStore.js', () => ({
  readUsageRecords: vi.fn(),
}))
vi.mock('../../budget/budget.js', () => ({
  getLimitUsageSnapshot: vi.fn(),
}))
// Mock only the data source; keep the real percentile helper the tool reuses.
vi.mock('../../observability/metrics-snapshot.js', async (orig) => ({
  ...(await orig<typeof import('../../observability/metrics-snapshot.js')>()),
  getMetricsSnapshot: vi.fn(),
}))

import { readConfig } from '../../config/loader.js'
import { routeRequest } from '../../routing/router.js'
import { scoreOrchestratorCandidates } from '../../routing/orchestrate.js'
import { readUsageRecords } from '../../usage/usageStore.js'
import { getLimitUsageSnapshot } from '../../budget/budget.js'
import { getMetricsSnapshot } from '../../observability/metrics-snapshot.js'
import {
  listModelsTool,
  getModelInstanceTool,
  routePreviewTool,
  usageSummaryTool,
  getCallTool,
  budgetStatusTool,
  metricsSnapshotTool,
  modelHealthTool,
  listRoutersTool,
  getRouterTool,
} from './read.js'
import { listSpendGroupsTool, listSpendLimitsTool, getSpendGroupDashboardTool } from './spend.js'
import { toolAccess } from '../access.js'
import { TEST_MCP_TOKEN } from '../../../test-support/mcp-auth.js'
import { expectNoSecrets } from './expectNoSecrets.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { mcpAuthContext, TEST_MCP_ROUTER, noApi } from '../../../test-support/mcp-auth.js'

const mockReadConfig = vi.mocked(readConfig)
const mockRouteRequest = vi.mocked(routeRequest)
const mockReadUsageRecords = vi.mocked(readUsageRecords)
const mockGetLimitUsageSnapshot = vi.mocked(getLimitUsageSnapshot)
const mockGetMetricsSnapshot = vi.mocked(getMetricsSnapshot)

const SECRET_KEY = 'sk-secret-openai-key-abc123'
const SECRET_CF = 'cf-clearance-cookie-xyz'

function model(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    apiKey: SECRET_KEY,
    cfClearance: SECRET_CF,
    cost: { inputPerMillion: 2.5, outputPerMillion: 10 },
    contextWindow: 128000,
    ...overrides,
  }
}

const router = TEST_MCP_ROUTER

// Single accessible router: routerId stays optional on every router-scoped tool.
const authCtx = mcpAuthContext()

// list_models is gateway-wide; the handler ignores authCtx entirely.
const emptyAuthCtx = mcpAuthContext({ routers: [] })

function mockModels(models: ModelConfig[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never
    if (key === 'instances') return instances as never
    return [] as never
  })
}

describe('listModelsTool', () => {
  beforeEach(() => {
    mockReadConfig.mockReset()
  })

  it('is a read-scoped tool gated on the catalog DI token', () => {
    expect(listModelsTool.name).toBe('list_models')
    expect(listModelsTool.scope).toBe('read')
    expect(listModelsTool.requires.key).toBe('catalog.registry')
  })


  it('says billing: subscription only on a model of a subscription provider with no price above 0 (ROUT-1337)', async () => {
    const free = { inputPerMillion: 0, outputPerMillion: 0 }
    mockModels([
      model({ id: 'claude/sub', provider: 'anthropic-oauth', cost: free }),
      { ...model({ id: 'copilot/none', provider: 'github-copilot' }), cost: undefined } as never,
      model({ id: 'claude/paid', provider: 'anthropic-oauth', cost: { inputPerMillion: 3, outputPerMillion: 15 } }),
      model({ id: 'ollama/free', provider: 'ollama', cost: free }),
    ])
    const byId = Object.fromEntries((JSON.parse((await listModelsTool.handler({}, emptyAuthCtx, noApi)).content[0]!.text) as Array<Record<string, unknown>>).map(m => [m['id'], m]))
    expect(byId['claude/sub']).toMatchObject({ billing: 'subscription' })
    expect(byId['copilot/none']).toMatchObject({ billing: 'subscription' })
    expect(byId['claude/paid']).not.toHaveProperty('billing')
    expect(byId['ollama/free']).not.toHaveProperty('billing')
    const one = JSON.parse((await getModelInstanceTool.handler({ id: 'claude/sub' }, emptyAuthCtx, noApi)).content[0]!.text)
    expect(one.billing).toBe('subscription')
  })

  it('marks a decision model with decision: true, and leaves chat models without the flag (ROUT-1105)', async () => {
    mockModels([
      model(),
      model({ id: 'custom/decider', provider: 'custom', capabilities: { decision: true, json: true } }),
    ])
    const res = await listModelsTool.handler({}, emptyAuthCtx, noApi)
    const byId = Object.fromEntries((JSON.parse(res.content[0]!.text) as Array<Record<string, unknown>>).map(m => [m['id'], m]))
    expect(byId['custom/decider']).toMatchObject({ decision: true, enabled: true })
    expect(byId['openai/gpt-4o']).not.toHaveProperty('decision')
  })

  it('lists id/provider/contextWindow for each configured model', async () => {
    mockModels([
      model(),
      model({
        id: 'anthropic/claude',
        provider: 'anthropic',
        contextWindow: 200000,
        apiKey: 'sk-ant-secret',
      }),
    ])

    const res = await listModelsTool.handler({}, emptyAuthCtx, noApi)

    expect(res.isError).toBeUndefined()
    const parsed = JSON.parse(res.content[0]!.text)
    const effective = { supported: null, levels: null, origin: 'unset', default: false, defaultLevel: null, defaultOrigin: 'unset', storedIgnored: false }
    expect(parsed).toEqual([
      { id: 'openai/gpt-4o', provider: 'openai', contextWindow: 128000, enabled: true, status: 'enabled', kind: 'chat', effective, currentPrice: { inputPerMillion: 2.5, outputPerMillion: 10 } },
      { id: 'anthropic/claude', provider: 'anthropic', contextWindow: 200000, enabled: true, status: 'enabled', kind: 'chat', effective, currentPrice: { inputPerMillion: 2.5, outputPerMillion: 10 } },
    ])
  })

  it('reports enabled and status for disabled, new and unavailable models (ROUT-437)', async () => {
    mockModels([
      model({ id: 'a/on' }),
      model({ id: 'a/off', enabled: false }),
      model({ id: 'a/new', enabled: false, isNew: true, source: 'catalog' }),
      model({ id: 'a/gone', source: 'catalog', unavailable: 'removed' }),
      model({ id: 'a/dep', enabled: false, isNew: true, source: 'catalog', unavailable: 'deprecated' }),
    ])

    const res = await listModelsTool.handler({}, emptyAuthCtx, noApi)

    const byId = Object.fromEntries(
      (JSON.parse(res.content[0]!.text) as Array<{ id: string; enabled: boolean; status: string }>).map((m) => [m.id, m]),
    )
    expect(byId['a/on']).toMatchObject({ enabled: true, status: 'enabled' })
    expect(byId['a/off']).toMatchObject({ enabled: false, status: 'disabled' })
    expect(byId['a/new']).toMatchObject({ enabled: false, status: 'new' })
    expect(byId['a/gone']).toMatchObject({ enabled: false, status: 'unavailable (removed)' })
    expect(byId['a/dep']).toMatchObject({ enabled: false, status: 'unavailable (deprecated)' })
  })

  it('never leaks provider secrets in the output text', async () => {
    mockModels([model()])

    const res = await listModelsTool.handler({}, emptyAuthCtx, noApi)

    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })
})

describe('getModelInstanceTool', () => {
  beforeEach(() => mockReadConfig.mockReset())

  it('is a read-scoped tool gated on the catalog DI token', () => {
    expect(getModelInstanceTool.name).toBe('get_model')
    expect(getModelInstanceTool.scope).toBe('read')
    expect(getModelInstanceTool.requires.key).toBe('catalog.registry')
  })

  it('returns id/provider/contextWindow for the requested model, no secrets', async () => {
    mockModels([model()])

    const res = await getModelInstanceTool.handler({ id: 'openai/gpt-4o' }, emptyAuthCtx, noApi)

    expect(res.isError).toBeUndefined()
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      id: 'openai/gpt-4o',
      provider: 'openai',
      contextWindow: 128000,
      enabled: true,
      status: 'enabled',
      kind: 'chat', currentPrice: { inputPerMillion: 2.5, outputPerMillion: 10 },
      effective: { supported: null, levels: null, origin: 'unset', default: false, defaultLevel: null, defaultOrigin: 'unset', storedIgnored: false },
    })
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })

  it('returns enabled and status for a disabled model (ROUT-437)', async () => {
    mockModels([model({ enabled: false, isNew: true, source: 'catalog' })])

    const res = await getModelInstanceTool.handler({ id: 'openai/gpt-4o' }, emptyAuthCtx, noApi)

    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ enabled: false, status: 'new' })
  })

  it('adds quota to quota models only, in get_model and list_models, without secrets (ROUT-1061)', async () => {
    const { instances, connections } = splitModelsIntoInstancesConnections([
      model(),
      model({ id: 'sub/claude-sonnet-x', provider: 'anthropic-oauth', cost: { inputPerMillion: 0, outputPerMillion: 0 } }),
      model({ id: 'cop/mystery', provider: 'github-copilot', cost: { inputPerMillion: 0, outputPerMillion: 0 } }),
    ])
    connections[1]!.quotaCost = { inputPerMillion: 10, outputPerMillion: 50 }
    mockReadConfig.mockImplementation(async (key: string) =>
      (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)

    const list = JSON.parse((await listModelsTool.handler({}, emptyAuthCtx, noApi)).content[0]!.text) as Array<{ quota?: unknown }>
    expect(list[0]).not.toHaveProperty('quota')
    expect(list[1]!.quota).toEqual({ reason: 'subscription', pricePerMillion: 30, costFrom: 'quotaCost' })
    expect(list[2]!.quota).toEqual({ reason: 'subscription', priceUnknown: true })
    const one = (await getModelInstanceTool.handler({ id: 'sub/claude-sonnet-x' }, emptyAuthCtx, noApi)).content[0]!.text
    expect(JSON.parse(one).quota).toEqual(list[1]!.quota)
    expectNoSecrets(one, [SECRET_KEY, SECRET_CF])
  })

  it('returns an isError result when the model is not found', async () => {
    mockModels([model()])

    const res = await getModelInstanceTool.handler({ id: 'nope' }, emptyAuthCtx, noApi)

    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('nope')
  })
})

describe('routePreviewTool', () => {
  beforeEach(() => mockRouteRequest.mockReset())

  it('is a read-scoped tool gated on the router DI token', () => {
    expect(routePreviewTool.name).toBe('route_preview')
    expect(routePreviewTool.scope).toBe('read')
    expect(routePreviewTool.requires.key).toBe('routing.router')
  })

  it('returns ordered candidate ids/weights and the trace for the auth router', async () => {
    mockModels([model()])
    mockRouteRequest.mockResolvedValue({
      models: [
        { model: 'openai/gpt-4o', weight: 2 },
        { model: 'anthropic/claude', weight: 1 },
      ],
      trace: [{ panel: 'router-response', message: 'router:result', details: { final: [] } }],
    } as never)

    const res = await routePreviewTool.handler(
      { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
      authCtx, noApi)

    expect(res.isError).toBeUndefined()
    const parsed = JSON.parse(res.content[0]!.text)
    expect(parsed.models.map((m: { model: string; weight: number }) => ({ model: m.model, weight: m.weight }))).toEqual([
      { model: 'openai/gpt-4o', weight: 2 },
      { model: 'anthropic/claude', weight: 1 },
    ])
    expect(parsed.trace[0].message).toBe('router:result')
    // routeRequest is called with the resolved router, minimal request.
    const call = mockRouteRequest.mock.calls[0]!
    expect(call[1]).toBe(router)
  })

  describe('fixed effort per task (ROUT-1251)', () => {
    const cc = (over: object = {}) => ({ enabled: true, policies: [{ type: 'input-size', enabled: true }], tiers: { low: { effort: 'low' } }, ...over })
    const decision = { tier: 'low', source: 'router', signals: [], desired: { effort: 'low' } }
    const preview = async (r: object, callDecision?: object) => {
      mockModels([model()])
      mockRouteRequest.mockResolvedValue({ models: [{ model: 'openai/gpt-4o', weight: 1 }], trace: [], ...(callDecision ? { callDecision } : {}) } as never)
      return JSON.parse((await routePreviewTool.handler({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }, mcpAuthContext({ routers: [{ ...router, ...r }] as never }), noApi)).content[0]!.text)
    }

    it('reports the setting in force next to the tier, true or false, in both branches', async () => {
      expect((await preview({ callConfig: cc({ fixedEffortPerTask: true }) }, decision)).callConfig).toMatchObject({ tier: 'low', fixedEffortPerTask: true })
      expect((await preview({ callConfig: cc() }, decision)).callConfig).toMatchObject({ tier: 'low', fixedEffortPerTask: false })
      expect((await preview({ callConfig: cc({ enabled: false, fixedEffortPerTask: true }) })).callConfig).toEqual({ tier: null, reason: 'off', fixedEffortPerTask: true })
    })

    it('a router without a call configuration has no callConfig at all', async () => {
      expect(await preview({})).not.toHaveProperty('callConfig')
    })

    it('reads the linked routing profile; a profile that no longer exists falls back to the router', async () => {
      const profile = { id: 'p1', kind: 'routing', label: 'P', builtin: false, version: 1, policies: [], selector: 'weighted', fallbackStrategy: 'next', callConfig: cc({ fixedEffortPerTask: true }) }
      const bound = { routingProfileId: 'p1', callConfig: cc() }
      mockModels([model()])
      const base = mockReadConfig.getMockImplementation()!
      const withProfile = (async (key: string) => (key === 'profiles' ? [profile] : base(key as never))) as never
      mockReadConfig.mockImplementation(withProfile)
      mockRouteRequest.mockResolvedValue({ models: [{ model: 'openai/gpt-4o', weight: 1 }], trace: [], callDecision: decision } as never)
      const ctx = mcpAuthContext({ routers: [{ ...router, ...bound }] as never })
      const out = JSON.parse((await routePreviewTool.handler({ model: 'auto', messages: [] }, ctx, noApi)).content[0]!.text)
      expect(out.callConfig.fixedEffortPerTask).toBe(true)
      // get_router reports the router's own setting (what the write tools change), not the profile's.
      expect(JSON.parse((await getRouterTool.handler({}, ctx, noApi)).content[0]!.text).fixedEffortPerTask).toBe(false)
      expect((await preview({ routingProfileId: 'gone', callConfig: cc({ fixedEffortPerTask: true }) }, decision)).callConfig.fixedEffortPerTask).toBe(true)
    })
  })

  describe('accessory request (ROUT-1221)', () => {
    const rule = { enabled: true, serveWith: 'models' as const, modelIds: ['openai/gpt-4o'] }
    const ruled = (over: Partial<RouterConfig> = {}) => mcpAuthContext({
      routers: [{
        ...router, models: [{ modelId: 'anthropic/claude' }], auxiliaryRequests: rule, optimizersEnabled: true,
        optimizers: { steps: [{ id: 'ccr', enabled: true }] },
        compactor: { enabled: true, mode: 'if-needed', policies: [{ id: 'clear-tool-results', enabled: true }] },
        ...over,
      } as unknown as RouterConfig],
    })
    const preview = async (input: Record<string, unknown>, ctx = ruled()) => {
      mockModels([model({ id: 'anthropic/claude', provider: 'anthropic' }), model()])
      mockRouteRequest.mockResolvedValue({
        models: [{ model: 'openai/gpt-4o', weight: 1 }, { model: 'anthropic/claude', weight: 0.5 }],
        trace: [
          { panel: 'router-request', message: 'router:auxiliary', details: { kind: 'classifier', mode: 'models', preferred: ['openai/gpt-4o'], served: 'openai/gpt-4o' } },
          { panel: 'router-response', message: 'router:result', details: { note: 'auxiliary_request', served: 'dedicated' } },
        ],
      } as never)
      const res = await routePreviewTool.handler({ model: 'claude-sonnet-5-5', messages: [], ...input }, ctx, noApi)
      return { res, parsed: res.isError ? undefined : JSON.parse(res.content[0]!.text), call: mockRouteRequest.mock.calls[0]! }
    }

    it('names the kind to the routing, and shows the note and the entry; no call configuration, optimizer or compactor decision', async () => {
      const { parsed, call } = await preview({ auxiliary: 'classifier' })
      expect(call[10]).toBe('classifier')
      expect(parsed.trace.map((t: { message: string }) => t.message)).toEqual(['router:auxiliary', 'router:result'])
      expect(parsed).not.toHaveProperty('callConfig')
      expect(parsed).not.toHaveProperty('optimizerCache')
      expect(parsed.models.every((m: object) => !('compactor' in m))).toBe(true)
    })

    it('without auxiliary the preview is what it was (compactor decisions, optimizer cache)', async () => {
      const { parsed, call } = await preview({})
      expect(call[10]).toBeUndefined()
      expect(parsed.optimizerCache).toBeDefined()
      expect(parsed.models[0].compactor).toBeDefined()
    })

    it('with the rule off the kind is passed on and the decisions stay (the routing says what it did)', async () => {
      const { parsed } = await preview({ auxiliary: 'title' }, ruled({ auxiliaryRequests: { ...rule, enabled: false } }))
      expect(parsed.optimizerCache).toBeDefined()
      expect(parsed.models[0].compactor).toBeDefined()
    })

    it('refuses a kind that does not exist', async () => {
      const { res } = await preview({ auxiliary: 'chat' })
      expect(res.isError).toBe(true)
      expect(res.content[0]!.text).toContain('classifier')
      expect(mockRouteRequest).not.toHaveBeenCalled()
    })

    it('lists the kinds in the input schema and keeps the permission router:read', () => {
      expect((routePreviewTool.inputSchema as any).properties.auxiliary.enum).toEqual(['classifier', 'title', 'summary', 'other'])
      expect(routePreviewTool.permission).toBe('router:read')
    })
  })

  describe('optimizer prompt cache (ROUT-1068)', () => {
    const withSteps = (over: Partial<RouterConfig> = {}) => mcpAuthContext({
      routers: [{
        ...router, models: [{ modelId: 'anthropic/claude' }], optimizersEnabled: true,
        optimizers: { steps: [{ id: 'ccr', enabled: true }, { id: 'rtk', enabled: true }, { id: 'relevance', enabled: false }] },
        ...over,
      } as RouterConfig],
    })
    const preview = async (ctx: ReturnType<typeof mcpAuthContext>) => {
      mockModels([model({ id: 'anthropic/claude', provider: 'anthropic' }), model({ id: 'ollama/x', provider: 'ollama', cost: { inputPerMillion: 0, outputPerMillion: 0 } })])
      mockRouteRequest.mockResolvedValue({ models: [], trace: [] } as never)
      const res = await routePreviewTool.handler({ model: 'auto', messages: [] }, ctx, noApi)
      return JSON.parse(res.content[0]!.text).optimizerCache
    }

    it.each([
      ['a cached candidate with cache rewrites inhibited', { inhibitCacheRewrites: true }, 'protected', true],
      ['nothing inhibited (the default)', {}, 'rewrite', false],
      ['no cached candidate', { models: [{ modelId: 'ollama/x' }], inhibitCacheRewrites: true }, 'none', false],
    ])('reports %s', async (_name, over, mode, skipped) => {
      expect(await preview(withSteps(over as Partial<RouterConfig>))).toEqual({
        mode,
        steps: [{ id: 'ccr', cacheSafety: 'moves-prefix', skipped }, { id: 'rtk', cacheSafety: 'tail-only', skipped: false }],
      })
    })

    it('says nothing when the optimizers switch is off', async () => {
      expect(await preview(withSteps({ optimizersEnabled: false }))).toBeUndefined()
    })
  })

  describe('compactor dry decision', () => {
    const big = 'x'.repeat(40_000) // ~10k estimated tokens
    const messages = [{ role: 'user', content: big }]
    const compactingRouter = {
      ...router,
      compactor: { enabled: true, mode: 'if-needed', policies: [{ id: 'clear-tool-results', enabled: true }] },
    } as unknown as RouterConfig

    beforeEach(() => {
      mockModels([
        model({ id: 'small', contextWindow: 4000 }),
        model({ id: 'large', contextWindow: 128000 }),
        { ...model({ id: 'nowin' }), contextWindow: undefined } as unknown as ModelConfig,
      ])
      mockRouteRequest.mockResolvedValue({
        models: [{ model: 'small', weight: 2 }, { model: 'large', weight: 1 }, { model: 'nowin', weight: 0 }],
        trace: [],
      } as never)
    })

    it('adds a per-candidate decision from the candidate window, keeping the candidate fields', async () => {
      const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [compactingRouter] }), noApi)
      const { models } = JSON.parse(res.content[0]!.text)
      expect(models[0]).toMatchObject({ model: 'small', weight: 2, compactor: { decision: 'would-compact', fits: false, wouldCompact: true, estimatedTokens: 10000, window: 4000, target: 3200 } })
      expect(models[1]).toMatchObject({ model: 'large', compactor: { decision: 'fits', fits: true, wouldCompact: false, window: 128000 } })
      expect(models[2].compactor).toEqual({ decision: 'unchecked', fits: true, wouldCompact: false, estimatedTokens: 10000 })
    })

    it('a candidate with prompt cache on a router that inhibits cache rewrites waits for the context limit (ROUT-1069)', async () => {
      mockModels([
        model({ id: 'small', provider: 'anthropic', contextWindow: 12_000 }),
        model({ id: 'large', provider: 'ollama', contextWindow: 12_000, cost: { inputPerMillion: 1, outputPerMillion: 1 } }),
      ])
      mockRouteRequest.mockResolvedValue({ models: [{ model: 'small', weight: 2 }, { model: 'large', weight: 1 }], trace: [] } as never)
      const protectedRouter = {
        ...compactingRouter,
        inhibitCacheRewrites: true,
        compactor: { enabled: true, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true }] },
      } as unknown as RouterConfig
      const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [protectedRouter] }), noApi)
      const { models } = JSON.parse(res.content[0]!.text)
      expect(models[0].compactor).toMatchObject({ decision: 'fits', wouldCompact: false, cacheProtected: true, triggerTokens: 10_800 })
      expect(models[1].compactor).toMatchObject({ decision: 'would-compact', wouldCompact: true })
      expect(models[1].compactor).not.toHaveProperty('cacheProtected')
    })

    it('without a compactor, an over-window candidate would be skipped unless it is the last one', async () => {
      mockRouteRequest.mockResolvedValue({
        models: [{ model: 'small', weight: 2 }, { model: 'small', weight: 1 }],
        trace: [],
      } as never)
      const res = await routePreviewTool.handler({ messages }, authCtx, noApi)
      const { models } = JSON.parse(res.content[0]!.text)
      expect(models.map((m: { compactor: { decision: string } }) => m.compactor.decision)).toEqual(['would-skip', 'unchecked'])
    })

    it('omits the field for passthrough routers', async () => {
      for (const kind of ['passthrough']) {
        const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [{ ...router, kind } as unknown as RouterConfig] }), noApi)
        const { models } = JSON.parse(res.content[0]!.text)
        expect(models.every((m: Record<string, unknown>) => !('compactor' in m))).toBe(true)
      }
    })
  })

  describe('orchestrator', () => {
    const orch = {
      id: 'orc', name: 'Orc', kind: 'orchestrator', models: [],
      candidates: [{ routerId: 'r2' }, { routerId: 'r1' }, { routerId: 'gone' }, { routerId: 'o2' }],
    } as unknown as RouterConfig

    it('returns ranked candidate routers and skipped ones, without calling routeRequest', async () => {
      mockReadConfig.mockResolvedValue([
        { id: 'r1', name: 'One', kind: 'router', models: [] },
        { id: 'r2', name: 'Two', kind: 'router', models: [] },
        { id: 'o2', name: 'Orc2', kind: 'orchestrator', models: [] },
      ] as never)
      vi.mocked(scoreOrchestratorCandidates).mockImplementation(async (_id, _c, _l, _p, _a, onRanked) => {
        const ranked = [{ candidate: { routerId: 'r1' }, quality: 0.91234567, index: 1 }, { candidate: { routerId: 'r2' }, quality: 0.5, index: 0 }]
        onRanked?.(ranked as never)
        return ranked.map((r) => r.candidate) as never
      })
      const res = await routePreviewTool.handler({ messages: [] }, mcpAuthContext({ routers: [orch] }), noApi)
      expect(res.isError).toBeUndefined()
      expect(JSON.parse(res.content[0]!.text)).toEqual({
        kind: 'orchestrator',
        rankingAlgorithm: 'default',
        candidates: [
          { rank: 1, routerId: 'r1', name: 'One', score: 0.9123 },
          { rank: 2, routerId: 'r2', name: 'Two', score: 0.5 },
        ],
        skipped: [
          { routerId: 'gone', reason: 'router not found' },
          { routerId: 'o2', reason: 'not a router' },
        ],
      })
      expect(mockRouteRequest).not.toHaveBeenCalled()
    })
  })

  it('resolves an explicit routerId against the accessible routers only', async () => {
    mockRouteRequest.mockResolvedValue({ models: [], trace: [] } as never)
    const beta = { id: 'proj-2', name: 'Beta', models: [] } as unknown as RouterConfig
    const ctx = mcpAuthContext({ routers: [router, beta] })

    const ok = await routePreviewTool.handler({ routerId: 'Beta' }, ctx, noApi)
    expect(ok.isError).toBeUndefined()
    expect(mockRouteRequest.mock.calls[0]![1]).toBe(beta)

    const denied = await routePreviewTool.handler({ routerId: 'proj-9' }, ctx, noApi)
    expect(denied.isError).toBe(true)
    expect(denied.content[0]!.text).toContain('not accessible')
  })

  it('requires routerId when the token reaches several routers', async () => {
    const ctx = mcpAuthContext({
      routers: [router, { id: 'proj-2', name: 'Beta', models: [] } as unknown as RouterConfig],
    })

    const res = await routePreviewTool.handler({}, ctx, noApi)

    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('routerId is required')
  })

  it('reports no accessible router when the token reaches none', async () => {
    const res = await routePreviewTool.handler({}, mcpAuthContext({ routers: [] }), noApi)

    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('no router')
  })

  it('leaks no upstream key in candidates or trace', async () => {
    // A realistic router trace: policy config already value-redacted by the
    // router, candidates carry only ids/weights. No provider secret appears.
    mockRouteRequest.mockResolvedValue({
      models: [{ model: 'openai/gpt-4o', weight: 1 }],
      trace: [
        {
          panel: 'router-request',
          message: 'router:policies',
          details: { policies: [{ type: 'llm', weight: 1, config: { key: '***' } }] },
        },
      ],
    } as never)

    const res = await routePreviewTool.handler({}, authCtx, noApi)

    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })
})


// GET /api/usage?cacheQuota=1 as the management client sees it (ROUT-1260): the tools pass its block on unchanged.
// usageAlerts (ROUT-1275) travels in the same block to get_usage_summary and get_metrics_snapshot.
const CQ = { total: { hitRate: null, quotaShare: null }, byRouter: {}, byModel: {}, usageAlerts: { 'proj-1': { quotaRate: { enabled: true, threshold: 500, value: 585, exceeded: true } } } }
const cqApi = { request: vi.fn(async () => ({ status: 200, body: { summary: {}, cacheQuota: CQ } })) }

describe('usageSummaryTool', () => {
  beforeEach(() => mockReadUsageRecords.mockReset())

  it('passes on cacheQuota of GET /api/usage?cacheQuota=1 for the resolved router, unchanged (ROUT-1260)', async () => {
    mockReadUsageRecords.mockResolvedValue([] as never)
    cqApi.request.mockClear()
    const out = JSON.parse((await usageSummaryTool.handler({ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', auxiliary: 'exclude' }, authCtx, cqApi)).content[0]!.text)
    expect(out.cacheQuota).toEqual(CQ)
    expect(cqApi.request).toHaveBeenCalledWith('GET', '/api/usage', { query: expect.objectContaining({ cacheQuota: '1', period: 'custom', routerId: 'proj-1', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00Z', auxiliary: 'exclude' }) })
  })

  it('passes on the two time-to-first-token figures of GET /api/usage, null without samples (ROUT-1331)', async () => {
    mockReadUsageRecords.mockResolvedValue([] as never)
    const summary = { ttftMedianMs: 100, ttftP95Ms: 200, ttftSamples: 3, answerTtftSamples: 0 }
    const api = { request: vi.fn(async () => ({ status: 200, body: { summary, cacheQuota: CQ } })) }
    const out = JSON.parse((await usageSummaryTool.handler({}, authCtx, api)).content[0]!.text)
    expect(out.ttft).toEqual({ ttftMedianMs: 100, ttftP95Ms: 200, ttftSamples: 3, answerTtftMedianMs: null, answerTtftP95Ms: null, answerTtftSamples: 0 })
  })

  it('returns the API error when the route refuses (ROUT-1260)', async () => {
    mockReadUsageRecords.mockResolvedValue([] as never)
    const denied = { request: vi.fn(async () => ({ status: 403, body: { error: 'forbidden', message: 'missing report:read' } })) }
    const res = await usageSummaryTool.handler({}, authCtx, denied)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('403')
  })

  it('is a read-scoped tool gated on the usage-tracker DI token', () => {
    expect(usageSummaryTool.name).toBe('get_usage_summary')
    expect(usageSummaryTool.scope).toBe('read')
    expect(usageSummaryTool.requires.key).toBe('usage.tracker')
  })

  it('counts the calls included in a subscription over the successful calls, and keeps a no-price call unpriced (ROUT-1338)', async () => {
    const at = new Date().toISOString()
    const base = { routerId: 'proj-1', timestamp: at, inputTokens: 10, outputTokens: 1, outcome: 'success' }
    mockReadConfig.mockImplementation((async (key: string) =>
      key === 'instances' ? [{ id: 'copilot', connectionId: 'c-cp' }, { id: 'gpt', connectionId: 'c-oai' }]
        : key === 'connections' ? [{ id: 'c-cp', providerId: 'github-copilot' }, { id: 'c-oai', providerId: 'openai' }] : []) as never)
    const read = async () => JSON.parse((await usageSummaryTool.handler({}, authCtx, cqApi)).content[0]!.text)
    // Copilot, no price: a known 0, never unpriced; its failed call is not counted at all.
    mockReadUsageRecords.mockResolvedValue([
      { ...base, id: 'a', modelId: 'copilot', modelResolved: true },
      { ...base, id: 'b', modelId: 'copilot', modelResolved: true, outcome: 'error' },
    ] as never)
    expect(await read()).toMatchObject({ count: 2, cost: 0, unpricedCalls: 0, subscriptionCalls: 1, subscriptionOnly: true })
    // Mixed with a paid call and a call with no price at all.
    mockReadUsageRecords.mockResolvedValue([
      { ...base, id: 'a', modelId: 'copilot', modelResolved: true },
      { ...base, id: 'c', modelId: 'gpt', cost: 0.5, priceInput: 1, priceOutput: 1 },
      { ...base, id: 'd', modelId: 'gpt', modelResolved: true },
    ] as never)
    expect(await read()).toMatchObject({ count: 3, cost: 0.5, unpricedCalls: 1, subscriptionCalls: 1, subscriptionOnly: false })
    // Nothing in the window: not subscription only.
    mockReadUsageRecords.mockResolvedValue([] as never)
    expect(await read()).toMatchObject({ count: 0, subscriptionCalls: 0, subscriptionOnly: false })
    expect(usageSummaryTool.permission).toBe('report:read')
  })

  it('narrows by accessory kind and counts the kinds of the whole window (ROUT-1110)', async () => {
    const at = new Date().toISOString()
    mockReadUsageRecords.mockResolvedValue([
      { routerId: 'proj-1', timestamp: at, outcome: 'success', cost: 1, inputTokens: 10, outputTokens: 1 },
      { routerId: 'proj-1', timestamp: at, outcome: 'success', cost: 2, inputTokens: 20, outputTokens: 2, auxiliary: 'classifier' },
      { routerId: 'proj-1', timestamp: at, outcome: 'success', cost: 4, inputTokens: 40, outputTokens: 4, auxiliary: 'title' },
      { routerId: 'proj-2', timestamp: at, outcome: 'success', cost: 8, inputTokens: 80, outputTokens: 8, auxiliary: 'title' },
    ] as never)
    const read = async (input: object) => JSON.parse(((await usageSummaryTool.handler(input, authCtx, cqApi)).content[0] as { text: string }).text)
    for (const [auxiliary, count, cost] of [[undefined, 3, 7], ['only', 2, 6], ['exclude', 1, 1], ['title', 1, 4]] as const) {
      const out = await read(auxiliary ? { auxiliary } : {})
      expect([out.count, out.cost, out.byAuxiliary]).toEqual([count, cost, { classifier: 1, title: 1 }])
    }
    const bad = await usageSummaryTool.handler({ auxiliary: 'nope' }, authCtx, cqApi)
    expect(bad.isError).toBe(true)
    expect(usageSummaryTool.permission).toBe('report:read')
  })

  it('aggregates count/cost/tokens for the auth router within the window only', async () => {
    const now = Date.now()
    const fixture = [
      { routerId: 'proj-1', timestamp: new Date(now - 3_600_000).toISOString(), cost: 0.5, inputTokens: 100, cachedInputTokens: 64, outputTokens: 40, outcome: 'success' },
      { routerId: 'proj-1', timestamp: new Date(now - 2 * 3_600_000).toISOString(), cost: 0.25, inputTokens: 50, outputTokens: 10, outcome: 'success' },
      // other router: excluded
      { routerId: 'proj-2', timestamp: new Date(now).toISOString(), outcome: 'success', cost: 99, inputTokens: 9, outputTokens: 9 },
      // out of window: excluded
      { routerId: 'proj-1', timestamp: new Date(now - 48 * 3_600_000).toISOString(), outcome: 'success', cost: 9, inputTokens: 9, outputTokens: 9 },
    ] as unknown as Array<{ timestamp: string }>
    // the real store applies the window; the mock must too
    mockReadUsageRecords.mockImplementation((async (opts?: { sinceMs?: number }) =>
      fixture.filter((r) => opts?.sinceMs === undefined || new Date(r.timestamp).getTime() >= opts.sinceMs)) as never)

    const res = await usageSummaryTool.handler({ windowHours: 24 }, authCtx, cqApi)

    expect(JSON.parse(res.content[0]!.text)).toEqual({
      routerId: 'proj-1',
      windowHours: 24,
      byAuxiliary: {},
      count: 2,
      cost: 0.75,
      unpricedCalls: 0,
      subscriptionCalls: 0,
      subscriptionOnly: false,
      unknownTokenCalls: 0,
      inputTokens: 150,
      cachedInputTokens: 64,
      outputTokens: 50,
      // One record reported reads, none reported writes: unknown, never 0.
      cacheCreationInputTokens: null,
      uncachedInputTokens: 36,
      unknownCacheCalls: 1,
      cacheSwitch: { uncachedInputTokens: 36, switches: 0, rewrittenTokens: 0, unknownTokenSwitches: 0, cost: 0, unpricedSwitches: 0 },
      cacheQuota: CQ,
      ttft: { ttftMedianMs: null, ttftP95Ms: null, ttftSamples: 0, answerTtftMedianMs: null, answerTtftP95Ms: null, answerTtftSamples: 0 },
    })
  })

  it('reports model changes in the cache with the same figures as GET /api/usage (ROUT-1108)', async () => {
    const now = Date.now()
    mockReadUsageRecords.mockResolvedValue([
      { routerId: 'proj-1', timestamp: new Date(now - 3_600_000).toISOString(), cost: 0.5, inputTokens: 1000, outputTokens: 40, cachedInputTokens: 200, outcome: 'success',
        cacheSwitch: { fromModel: 'a', contextTokens: 900, rewrittenTokens: 800, cost: 0.002, reason: 'model_change' } },
      { routerId: 'proj-1', timestamp: new Date(now - 2 * 3_600_000).toISOString(), cost: 0.1, inputTokens: 100, outputTokens: 10, outcome: 'success',
        cacheSwitch: { fromModel: 'a', contextTokens: 50, rewrittenTokens: null, cost: null, reason: 'model_change' } },
    ] as unknown as Awaited<ReturnType<typeof readUsageRecords>>)
    const res = await usageSummaryTool.handler({ windowHours: 24 }, authCtx, cqApi)
    expect(JSON.parse(res.content[0]!.text).cacheSwitch).toEqual({
      uncachedInputTokens: 800, switches: 2, rewrittenTokens: 800, unknownTokenSwitches: 1, cost: 0.002, unpricedSwitches: 0,
    })
  })

  it('gives the same cache reads, writes and input outside the cache as the usage API (ROUT-1135)', async () => {
    mockReadUsageRecords.mockResolvedValue([
      { routerId: 'proj-1', outcome: 'success', cost: 1, inputTokens: 1000, outputTokens: 5, cachedInputTokens: 600, cacheCreationInputTokens: 300 },
      { routerId: 'proj-1', outcome: 'success', cost: 1, inputTokens: 40, outputTokens: 5 },
    ] as never)

    const res = await usageSummaryTool.handler({}, authCtx, cqApi)

    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ cachedInputTokens: 600, cacheCreationInputTokens: 300, uncachedInputTokens: 100, unknownCacheCalls: 1 })
    expect(usageSummaryTool.permission).toBe('report:read')
  })

  it('keeps an unknown cost unknown instead of summing it as 0 (ROUT-1100)', async () => {
    const at = new Date().toISOString()
    mockReadUsageRecords.mockResolvedValue([
      { routerId: 'proj-1', timestamp: at, outcome: 'success', cost: null, inputTokens: 10, outputTokens: 1 },
      { routerId: 'proj-1', timestamp: at, outcome: 'success', inputTokens: 0, outputTokens: 0, tokensUnknown: true },
    ] as never)
    const out = JSON.parse((await usageSummaryTool.handler({}, authCtx, cqApi)).content[0]!.text)
    expect(out).toMatchObject({ count: 2, cost: null, unpricedCalls: 1, unknownTokenCalls: 1 })
  })

  it('without routerId reads every router the token reaches', async () => {
    const at = new Date().toISOString()
    mockReadUsageRecords.mockResolvedValue([
      { routerId: 'proj-1', timestamp: at, outcome: 'success', cost: 1, inputTokens: 1, outputTokens: 1 },
      { routerId: 'other', timestamp: at, outcome: 'success', cost: 4, inputTokens: 1, outputTokens: 1 },
    ] as never)
    const two = { ...authCtx, routers: [authCtx.routers[0]!, { ...authCtx.routers[0]!, id: 'other', name: 'other' }] }
    const out = JSON.parse((await usageSummaryTool.handler({}, two, cqApi)).content[0]!.text)
    expect(out).toMatchObject({ routerIds: ['proj-1', 'other'], count: 2, cost: 5 })
    expect(JSON.parse((await usageSummaryTool.handler({ routerId: 'proj-1' }, two, cqApi)).content[0]!.text)).toMatchObject({ routerId: 'proj-1', count: 1 })
    expect((await usageSummaryTool.handler({ routerId: 'nope' }, two, cqApi)).isError).toBe(true)
  })

  it('groupBy, tokenIds and compare are a view over GET /api/usage/aggregate with the same filters', async () => {
    const request = vi.fn().mockResolvedValue({ status: 200, body: { groupBy: 'token', rows: [] } })
    const out = await usageSummaryTool.handler({ groupBy: 'token', compare: 'previous', tokenIds: ['t1', 't2'], from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, authCtx, { request } as never)
    expect(JSON.parse(out.content[0]!.text)).toEqual({ groupBy: 'token', rows: [] })
    expect(request).toHaveBeenCalledWith('GET', '/api/usage/aggregate', { query: expect.objectContaining({
      groupBy: 'token', compare: 'previous', routerId: 'proj-1', tokenIds: 't1,t2', period: 'custom', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z',
    }) })
    request.mockResolvedValue({ status: 403, body: { error: 'Forbidden', message: 'Required permission: report:read' } })
    expect((await usageSummaryTool.handler({ groupBy: 'model' }, authCtx, { request } as never)).isError).toBe(true)
    expect((await usageSummaryTool.handler({ groupBy: 'model', from: 'nope' }, authCtx, { request } as never)).isError).toBe(true)
    expect((usageSummaryTool.inputSchema as { properties: object }).properties).toHaveProperty('compare')
  })

  it('experimentIds alone is a view over GET /api/usage/aggregate (ROUT-1021)', async () => {
    const request = vi.fn().mockResolvedValue({ status: 200, body: { groupBy: 'router', rows: [] } })
    await usageSummaryTool.handler({ experimentIds: ['e1', 'e2'] }, authCtx, { request } as never)
    expect(request).toHaveBeenCalledWith('GET', '/api/usage/aggregate', { query: expect.objectContaining({ groupBy: 'router', experimentIds: 'e1,e2' }) })
  })

  it('defaults to a 24h window and leaks no secrets', async () => {
    mockReadUsageRecords.mockResolvedValue([] as never)

    const res = await usageSummaryTool.handler({}, authCtx, cqApi)

    expect(JSON.parse(res.content[0]!.text).windowHours).toBe(24)
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })
})

describe('budgetStatusTool', () => {
  beforeEach(() => {
    mockReadConfig.mockReset()
    mockGetLimitUsageSnapshot.mockReset()
  })

  it('is a read-scoped tool gated on the budget DI token', () => {
    expect(budgetStatusTool.name).toBe('get_budget_status')
    expect(budgetStatusTool.scope).toBe('read')
    expect(budgetStatusTool.requires.key).toBe('cost.budget')
  })

  it('reports per-model limit snapshots for the router, no secrets', async () => {
    mockModels([model()])
    mockGetLimitUsageSnapshot.mockResolvedValue([
      { metric: 'cost', window: 'daily', value: 10, current: 3, remaining: 7 },
    ] as never)

    const res = await budgetStatusTool.handler({}, authCtx, noApi)

    expect(JSON.parse(res.content[0]!.text)).toEqual([
      {
        modelId: 'openai/gpt-4o',
        limits: [{ metric: 'cost', window: 'daily', value: 10, current: 3, remaining: 7 }],
      },
    ])
    expect(mockGetLimitUsageSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'openai/gpt-4o' }),
      router,
    )
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })
})

describe('metricsSnapshotTool', () => {
  beforeEach(() => mockGetMetricsSnapshot.mockReset())

  it('is a read-scoped tool gated on the observability DI token', () => {
    expect(metricsSnapshotTool.name).toBe('get_metrics_snapshot')
    expect(metricsSnapshotTool.scope).toBe('read')
    expect(metricsSnapshotTool.requires.key).toBe('observability.registry')
  })

  it('returns only the auth router slice, never other routers', async () => {
    mockGetMetricsSnapshot.mockResolvedValue({
      agg: {
        requests: new Map([
          ['a', { labels: { router: 'Alpha', model: 'openai/gpt-4o', provider: 'openai', status: 'success' }, value: 5 }],
          ['b', { labels: { router: 'Beta', model: 'x/secret-model', provider: 'openai', status: 'success' }, value: 99 }],
        ]),
        tokens: new Map([
          ['c', { labels: { router: 'Alpha', model: 'openai/gpt-4o', type: 'input' }, value: 200 }],
          ['d', { labels: { router: 'Beta', model: 'x/secret-model', type: 'input' }, value: 999 }],
        ]),
        cost: new Map([
          ['e', { labels: { router: 'Alpha', model: 'openai/gpt-4o' }, value: 1.5 }],
        ]),
        durations: new Map([
          ['f', { labels: { router: 'Alpha', model: 'openai/gpt-4o' }, latencies: [100, 200, 300] }],
          ['g', { labels: { router: 'Beta', model: 'x/secret-model' }, latencies: [1, 2] }],
        ]),
        fallbacks: new Map([
          ['h', { labels: { router: 'Alpha', model: 'anthropic-oauth/sonnet', quota: 'true' }, value: 2 }],
          ['i', { labels: { router: 'Beta', model: 'x/secret-model', quota: 'false' }, value: 7 }],
        ]),
      },
      routerName: (id: string) => id,
      modelInfo: (id: string) => ({ model: id, provider: 'x' }),
      records: [{ routerId: 'proj-1', modelId: 'openai/gpt-4o', outcome: 'success', cost: 1.5 }],
      routers: [],
      models: [],
    } as never)

    const res = await metricsSnapshotTool.handler({}, authCtx, cqApi)
    const parsed = JSON.parse(res.content[0]!.text)
    // Cache and quota of the last 24 hours from GET /api/usage?cacheQuota=1, for this router only (ROUT-1260).
    expect(parsed.cacheQuota).toEqual(CQ)
    expect(cqApi.request).toHaveBeenLastCalledWith('GET', '/api/usage', { query: expect.objectContaining({ cacheQuota: '1', routerId: authCtx.routers[0]!.id }) })

    expect(parsed.router).toEqual({ id: 'proj-1', name: 'Alpha' })
    expect(parsed.requests).toEqual([{ model: 'openai/gpt-4o', provider: 'openai', status: 'success', value: 5 }])
    expect(parsed.tokens).toEqual([{ model: 'openai/gpt-4o', type: 'input', value: 200 }])
    expect(parsed.cost).toEqual([{ model: 'openai/gpt-4o', value: 1.5, unpricedCalls: 0, unknownTokenCalls: 0, unknownCostCalls: 0 }])
    expect(parsed.latency).toEqual([{ model: 'openai/gpt-4o', count: 3, p50: 200, p95: 300 }])
    // Fallbacks: the count and whether the fallback model is a quota model (ROUT-1063).
    expect(parsed.fallbacks).toEqual([{ model: 'anthropic-oauth/sonnet', quota: true, value: 2 }])
    // No other router's name/model may appear.
    expect(res.content[0]!.text).not.toContain('Beta')
    expect(res.content[0]!.text).not.toContain('secret-model')
  })

  // Cost rows from the records of this router only, successful calls only (RLY-779).
  describe('cost rows (RLY-779)', () => {
    const costOf = async (records: unknown[]) => {
      mockGetMetricsSnapshot.mockResolvedValue({
        agg: {
          requests: new Map(),
          tokens: new Map(),
          cost: new Map([['e', { labels: { router: 'Alpha', model: 'openai/gpt-4o' }, value: 0 }]]),
          durations: new Map(),
          fallbacks: new Map(),
        },
        records,
        routerName: (id: string) => id,
        modelInfo: (id: string) => ({ model: id, provider: 'x' }),
        routers: [],
        models: [],
      } as never)
      const res = await metricsSnapshotTool.handler({}, authCtx, cqApi)
      return JSON.parse(res.content[0]!.text).cost
    }
    const call = (over: Record<string, unknown>) => ({ routerId: 'proj-1', modelId: 'openai/gpt-4o', outcome: 'success', ...over })

    it('is null with unpricedCalls when only unpriced calls succeeded', async () => {
      expect(await costOf([call({ cost: null })])).toEqual([{ model: 'openai/gpt-4o', value: null, unpricedCalls: 1, unknownTokenCalls: 0, unknownCostCalls: 1 }])
    })

    it('is a known 0 for a call included in a subscription, not unpriced', async () => {
      expect(await costOf([call({ cost: null, billing: 'subscription' })])).toEqual([{ model: 'openai/gpt-4o', value: 0, unpricedCalls: 0, unknownTokenCalls: 0, unknownCostCalls: 0 }])
    })

    it('is 0 when only failed calls exist', async () => {
      expect(await costOf([call({ outcome: 'error', cost: null })])).toEqual([{ model: 'openai/gpt-4o', value: 0, unpricedCalls: 0, unknownTokenCalls: 0, unknownCostCalls: 0 }])
    })

    it('sums the known costs and counts the unpriced one in a mix', async () => {
      expect(await costOf([call({ cost: 0.5 }), call({ cost: null })])).toEqual([{ model: 'openai/gpt-4o', value: 0.5, unpricedCalls: 1, unknownTokenCalls: 0, unknownCostCalls: 1 }])
    })

    it('is null and counts an unknown token count, not an unpriced call', async () => {
      expect(await costOf([call({ cost: null, tokensUnknown: true })])).toEqual([{ model: 'openai/gpt-4o', value: null, unpricedCalls: 0, unknownTokenCalls: 1, unknownCostCalls: 1 }])
    })

    it('leaves out the records of another router on the same model', async () => {
      expect(await costOf([call({ cost: 1 }), call({ routerId: 'proj-2', cost: 9 })])).toEqual([{ model: 'openai/gpt-4o', value: 1, unpricedCalls: 0, unknownTokenCalls: 0, unknownCostCalls: 0 }])
    })
  })
})

/** The management API as list_routers sees it: GET /api/routers answers `body` (ROUT-1112: the warnings come from there). */
const routersApi = (body: unknown = [], status = 200): McpManagementApi => ({ request: async () => ({ status, body }) })

describe('listRoutersTool', () => {
  beforeEach(() => mockReadConfig.mockReset())

  it('is a read-scoped tool gated on the config-store DI token', () => {
    expect(listRoutersTool.name).toBe('list_routers')
    expect(listRoutersTool.scope).toBe('read')
    expect(listRoutersTool.requires.key).toBe('config.store')
  })

  it('returns every accessible router, never one outside the token scope', async () => {
    // A second router exists in config; it is not in authCtx.routers, so it
    // must never appear in the output.
    mockReadConfig.mockResolvedValue([
      router,
      { id: 'proj-2', name: 'Beta', models: [] },
    ] as never)

    const res = await listRoutersTool.handler({}, authCtx, routersApi())
    const parsed = JSON.parse(res.content[0]!.text)

    expect(parsed).toEqual([{ id: 'proj-1', name: 'Alpha', revision: expect.any(String), modelCount: 1, models: [{ modelId: 'openai/gpt-4o' }], quotaLastResort: false, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: false, inhibitCostlierModels: false, fixedEffortPerTask: false }])
    expect(res.content[0]!.text).not.toContain('proj-2')
    expect(res.content[0]!.text).not.toContain('Beta')
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })

  it('reports the two inhibit switches as booleans, true only when stored true (ROUT-1149)', async () => {
    const ctx = mcpAuthContext({
      routers: [
        { ...router, inhibitCacheRewrites: true, inhibitCostlierModels: false, fixedEffortPerTask: false },
        { id: 'proj-2', name: 'Beta', models: [], inhibitCostlierModels: true, fixedEffortPerTask: false },
      ] as never,
    })
    const parsed = JSON.parse((await listRoutersTool.handler({}, ctx, routersApi())).content[0]!.text)
    expect(parsed).toEqual([
      { id: 'proj-1', name: 'Alpha', revision: expect.any(String), modelCount: 1, models: [{ modelId: 'openai/gpt-4o' }], quotaLastResort: false, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: true, inhibitCostlierModels: false, fixedEffortPerTask: false },
      { id: 'proj-2', name: 'Beta', revision: expect.any(String), modelCount: 0, models: [], quotaLastResort: false, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: false, inhibitCostlierModels: true, fixedEffortPerTask: false },
    ])
  })

  it('lists all routers the token owner can reach', async () => {
    const ctx = mcpAuthContext({
      routers: [
        router,
        { id: 'proj-2', name: 'Beta', models: [{ modelId: 'a' }, { modelId: 'b' }], quotaLastResort: true } as unknown as RouterConfig,
      ],
    })

    const parsed = JSON.parse((await listRoutersTool.handler({}, ctx, routersApi())).content[0]!.text)

    expect(parsed).toEqual([
      { id: 'proj-1', name: 'Alpha', revision: expect.any(String), modelCount: 1, models: [{ modelId: 'openai/gpt-4o' }], quotaLastResort: false, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: false, inhibitCostlierModels: false, fixedEffortPerTask: false },
      { id: 'proj-2', name: 'Beta', revision: expect.any(String), modelCount: 2, models: [{ modelId: 'a' }, { modelId: 'b' }], quotaLastResort: true, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: false, inhibitCostlierModels: false, fixedEffortPerTask: false },
    ])
  })

  const warning = { code: 'targets_single_subscription', providerId: 'custom', connectionId: 'sub-a', targetModelIds: ['openai/gpt-4o'], suggestedModelIds: [] }

  it('adds routingWarnings from the API answer, [] included, and leaves an orchestrator without the field (ROUT-1112)', async () => {
    const ctx = mcpAuthContext({
      routers: [router, { id: 'proj-2', name: 'Beta', models: [] }, { id: 'orch', name: 'Orch', kind: 'orchestrator', models: [] }] as never,
    })
    const api = routersApi([
      { id: 'proj-1', routingWarnings: [warning] },
      { id: 'proj-2', routingWarnings: [] },
      { id: 'orch' },
    ])
    const parsed = JSON.parse((await listRoutersTool.handler({}, ctx, api)).content[0]!.text)
    expect(parsed[0].routingWarnings).toEqual([warning])
    expect(parsed[1].routingWarnings).toEqual([])
    expect(parsed[2]).not.toHaveProperty('routingWarnings')
  })

  it('passes an API refusal on as an error', async () => {
    const ctx = mcpAuthContext({ routers: [router] })
    const refused = await listRoutersTool.handler({}, ctx, routersApi({ error: 'Forbidden', message: 'Required permission: router:read' }, 403))
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toContain('403')
  })
})

describe('tool permissions', () => {
  it('gates every read tool on the matching dashboard permission', () => {
    expect(listModelsTool.permission).toBe('model:read')
    expect(getModelInstanceTool.permission).toBe('model:read')
    expect(routePreviewTool.permission).toBe('router:read')
    expect(listRoutersTool.permission).toBe('router:read')
    expect(usageSummaryTool.permission).toBe('report:read')
    expect(budgetStatusTool.permission).toBe('report:read')
    expect(metricsSnapshotTool.permission).toBe('report:read')
    expect(modelHealthTool.permission).toBe('report:read')
  })
})

describe('modelHealthTool (ROUT-1128)', () => {
  beforeEach(() => mockReadUsageRecords.mockReset())

  const usage = (routerId: string, outcome: string, withTools: boolean, ageMs = 60_000) => ({
    id: `u-${Math.random()}`, timestamp: new Date(Date.now() - ageMs).toISOString(), routerId,
    modelId: 'openai/gpt-4o', inputTokens: 1, outputTokens: 1, cost: 0, latencyMs: 100, outcome,
    callType: 'completion', ...(withTools ? { withTools: true } : {}),
  })

  it('is a read tool gated on report:read and the usage module', () => {
    expect(modelHealthTool.name).toBe('get_model_health')
    expect(modelHealthTool.scope).toBe('read')
    expect(modelHealthTool.requires.key).toBe('usage.tracker')
  })

  it('returns the same health numbers as the route, with the tool-class rate', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([
      usage(TEST_MCP_ROUTER.id, 'success', false),
      usage(TEST_MCP_ROUTER.id, 'error', true),
    ] as never)
    const res = await modelHealthTool.handler({}, mcpAuthContext(), noApi)
    const [entry] = JSON.parse(res.content[0]!.text).models
    expect(entry.modelId).toBe('openai/gpt-4o')
    expect(entry.errorRate).toBeCloseTo(0.5)
    expect(entry.toolRequests).toEqual({ total: 1, errors: 1, errorRate: 1, status: 'unavailable' })
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })

  it('reports toolRequests null when the window had no request with tools', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([usage(TEST_MCP_ROUTER.id, 'success', false)] as never)
    const res = await modelHealthTool.handler({}, mcpAuthContext(), noApi)
    expect(JSON.parse(res.content[0]!.text).models[0].toolRequests).toBeNull()
  })

  it('counts only usage from the routers the token reaches', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([
      usage('other-router', 'error', true),
      usage('other-router', 'error', false),
    ] as never)
    const res = await modelHealthTool.handler({}, mcpAuthContext(), noApi)
    const [entry] = JSON.parse(res.content[0]!.text).models
    expect(entry.requestsLastHour).toBe(0)
    expect(entry.toolRequests).toBeNull()
  })

  it('on http says the live state is available and withholds the breaker list without resilience:read (ROUT-1098)', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([] as never)
    const out = JSON.parse((await modelHealthTool.handler({}, mcpAuthContext(), noApi)).content[0]!.text)
    expect(out.liveState).toEqual({ available: true })
    expect(out.resilience).toMatchObject({ available: false })
    expect(out.resilience.reason).toContain('resilience:read')
    expect(out.models[0].circuitState).toBe('closed')
  })

  it('returns the full breaker list from /api/resilience when the token holds resilience:read', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([] as never)
    // ROUT-1200: the pause fields (reason/window/origin) flow through untouched — the tool spreads the API body.
    const entry = { key: { level: 'model', id: 'x' }, state: 'open', reason: 'provider-limit', window: 'unified-5h', origin: 'provider' }
    const api = { request: vi.fn().mockResolvedValue({ status: 200, body: { entries: [entry] } }) }
    const ctx = mcpAuthContext({ permissions: ['report:read', 'resilience:read'] as never })
    const out = JSON.parse((await modelHealthTool.handler({}, ctx, api as never)).content[0]!.text)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/resilience')
    expect(out.resilience).toMatchObject({ available: true, entries: [entry] })
  })

  it('on stdio declares the in-memory state unavailable and never reports circuits as closed', async () => {
    mockModels([model()])
    mockReadUsageRecords.mockResolvedValue([] as never)
    const ctx = mcpAuthContext({ permissions: ['report:read', 'resilience:read'] as never, transport: 'stdio' })
    const out = JSON.parse((await modelHealthTool.handler({}, ctx, noApi)).content[0]!.text)
    expect(out.liveState.available).toBe(false)
    expect(out.liveState.reason).toContain('stdio')
    expect(out.resilience.available).toBe(false)
    expect(out.models[0]).toMatchObject({ circuitState: null, cooldownUntil: null, lockoutUntil: null })
  })

  it('refuses a routerId the token cannot reach, like the other router-scoped tools', async () => {
    const res = await modelHealthTool.handler({ routerId: 'not-mine' }, mcpAuthContext(), noApi)
    expect(res.isError).toBe(true)
  })
})

describe('getRouterTool (ROUT-1075)', () => {
  const secretRouter = {
    id: 'proj-1',
    name: 'Alpha',
    tokens: [{ id: 't1', token: SECRET_KEY, createdAt: '' }],
    members: [],
    models: [{ modelId: 'openai/gpt-4o', prompt: SECRET_CF }, { modelId: 'openai/gpt-5-nano', enabled: false }],
    policies: [{ type: 'llm', enabled: true, config: { apiKey: SECRET_KEY } }],
  }

  it('is a read-scoped tool that needs router:read and says what keepModelInToolLoop does', () => {
    expect(getRouterTool.name).toBe('get_router')
    expect(getRouterTool.scope).toBe('read')
    expect(getRouterTool.permission).toBe('router:read')
    expect(getRouterTool.requires.key).toBe('config.store')
    expect(getRouterTool.description).toContain('Keep the same model for every tool step of a task, on all protocols')
  })

  it('returns the whitelisted view: switches off when unset, no token, prompt or policy setting', async () => {
    const res = await getRouterTool.handler({}, mcpAuthContext({ routers: [secretRouter] as never }), noApi)
    expect(res.isError).toBeUndefined()
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      id: 'proj-1', name: 'Alpha', revision: expect.any(String), kind: 'router', modelCount: 2,
      models: [{ modelId: 'openai/gpt-4o', enabled: true }, { modelId: 'openai/gpt-5-nano', enabled: false }],
      quotaLastResort: false, forwardUnreadableRequests: false, quotaConsumptionAlert: null, usageAlerts: null, keepModelInToolLoop: false, reasoningOutput: null, auxiliaryRequests: null, inhibitCacheRewrites: false, inhibitCostlierModels: false,
      fixedEffortPerTask: false,
    })
    expectNoSecrets(res.content[0]!.text, [SECRET_KEY, SECRET_CF])
  })

  it('finds a router by name and reports keepModelInToolLoop true when stored true', async () => {
    const ctx = mcpAuthContext({ routers: [secretRouter, { id: 'proj-2', name: 'Beta', kind: 'orchestrator', models: [], keepModelInToolLoop: true }] as never })
    const res = await getRouterTool.handler({ routerId: 'Beta' }, ctx, noApi)
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ id: 'proj-2', kind: 'orchestrator', keepModelInToolLoop: true, models: [] })
  })

  it('reports reasoningOutput as stored, null when not set, and says what it does (ROUT-1340)', async () => {
    const ctx = mcpAuthContext({ routers: [{ id: 'proj-2', name: 'Beta', kind: 'router', models: [], reasoningOutput: 'hide' }, { id: 'proj-3', name: 'Gamma', kind: 'router', models: [] }] as never })
    expect(JSON.parse((await getRouterTool.handler({ routerId: 'Beta' }, ctx, noApi)).content[0]!.text).reasoningOutput).toBe('hide')
    expect(JSON.parse((await getRouterTool.handler({ routerId: 'Gamma' }, ctx, noApi)).content[0]!.text).reasoningOutput).toBeNull()
    expect(getRouterTool.description).toContain('reasoningOutput')
  })

  it('reports fixedEffortPerTask as stored on the router, false when unset (ROUT-1251)', async () => {
    const on = { ...secretRouter, callConfig: { enabled: true, tiers: {}, fixedEffortPerTask: true } }
    expect(JSON.parse((await getRouterTool.handler({}, mcpAuthContext({ routers: [on] as never }), noApi)).content[0]!.text).fixedEffortPerTask).toBe(true)
    const listed = JSON.parse((await listRoutersTool.handler({}, mcpAuthContext({ routers: [on, { id: 'proj-2', name: 'Beta', models: [] }] as never }), routersApi())).content[0]!.text)
    expect(listed.map((r: { fixedEffortPerTask: boolean }) => r.fixedEffortPerTask)).toEqual([true, false])
  })

  it('refuses a router outside the owner scope, and asks which one when several are reachable', async () => {
    const outside = await getRouterTool.handler({ routerId: 'proj-9' }, mcpAuthContext({ routers: [secretRouter] as never }), noApi)
    expect(outside.isError).toBe(true)
    expect(outside.content[0]!.text).toContain('not found or not accessible')
    const several = await getRouterTool.handler({}, mcpAuthContext({ routers: [secretRouter, { id: 'proj-2', name: 'Beta', models: [] }] as never }), noApi)
    expect(several.isError).toBe(true)
    expect(several.content[0]!.text).toContain('routerId is required')
  })
})

describe('getCallTool (ROUT-1103)', () => {
  beforeEach(() => { mockReadUsageRecords.mockReset(); mockReadConfig.mockReset().mockResolvedValue([] as never) })
  const call = { id: 'c1', routerId: 'proj-1', timestamp: new Date().toISOString(), modelId: 'm', inputTokens: 10, outputTokens: 1, cost: 0.1, latencyMs: 5, outcome: 'success', traceId: 't1', trace: [{ panel: 'request', message: 'request:received', details: { messageCount: 1, toolCount: 0 }, content: { prompt: 'SECRET-PROMPT' } }] }
  const run = async (input: object) => getCallTool.handler(input, authCtx, noApi)

  it('is a read tool needing report:read and the usage tracker', () => {
    expect([getCallTool.name, getCallTool.scope, getCallTool.permission, getCallTool.requires.key]).toEqual(['get_call', 'read', 'report:read', 'usage.tracker'])
  })

  it('returns the essential record and the summary, by record id or trace id, with no content', async () => {
    mockReadUsageRecords.mockResolvedValue([call] as never)
    for (const id of ['c1', 't1']) {
      const out = JSON.parse((await run({ id })).content[0]!.text)
      expect(out.record).toMatchObject({ id: 'c1', routerId: 'proj-1', callType: 'completion' })
      expect(out.summary).toMatchObject({ recordId: 'c1', request: { messages: 1 } })
      expect(JSON.stringify(out)).not.toContain('SECRET-PROMPT')
      expect(out).not.toHaveProperty('trace')
    }
  })

  it('the summary carries the fixed-effort reason only when the call recorded one (ROUT-1251)', async () => {
    mockReadUsageRecords.mockResolvedValue([{ ...call, callConfig: { tier: 'low', source: 'router', applied: { effort: 'low' }, effortReason: 'remembered' } }] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.decision.effortReason).toBe('remembered')
    mockReadUsageRecords.mockResolvedValue([{ ...call, callConfig: { tier: 'low', source: 'router', applied: { effort: 'low' } } }] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.decision).not.toHaveProperty('effortReason')
  })

  it('carries the cache affinity change of the call, including why the hold was released (ROUT-1266)', async () => {
    mockReadUsageRecords.mockResolvedValue([{ ...call, cacheSwitch: { fromModel: 'old', contextTokens: 900, rewrittenTokens: 800, cost: 0.002, reason: 'model_change', pinReleased: 'limit' } }] as never)
    const out = JSON.parse((await run({ id: 'c1' })).content[0]!.text)
    expect(out.record.cacheSwitch).toEqual({ fromModel: 'old', contextTokens: 900, rewrittenTokens: 800, cost: 0.002, reason: 'model_change', pinReleased: 'limit' })
    // A call that made no model change carries no cacheSwitch at all.
    mockReadUsageRecords.mockResolvedValue([call] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).record).not.toHaveProperty('cacheSwitch')
  })

  it('reads billing by the rule: a 0.6.2 record with a price shows its cost, an old free record is a subscription (ROUT-1337)', async () => {
    mockReadConfig.mockImplementation(async (key: string) => (key === 'instances'
      ? [{ id: 'm', connectionId: 'c-oauth', upstreamModelId: 'x', contextWindow: 1 }]
      : key === 'connections' ? [{ id: 'c-oauth', providerId: 'anthropic-oauth' }] : []) as never)
    const paid = { ...call, billing: 'subscription', cost: 0.1, priceInput: 3, priceOutput: 15 }
    mockReadUsageRecords.mockResolvedValue([paid] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.cost).toMatchObject({ billing: 'pay_per_use', costUsd: 0.1 })
    const free = { ...call, cost: 0, priceInput: 0, priceOutput: 0 }
    mockReadUsageRecords.mockResolvedValue([free] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.cost).toMatchObject({ billing: 'subscription', costUsd: null })
    expect(free).not.toHaveProperty('billing')
  })

  it('the summary carries total latency, ttft, generation speed with its reason and the request total (ROUT-1297)', async () => {
    const streamed = { ...call, outputTokens: 192, latencyMs: 4000, ttftMs: 1000, outputChunks: 40, billing: 'subscription', cost: 0,
      trace: [{ panel: 'request', message: 'request:received', details: { messageCount: 1, stream: true, estimatePartial: false } }, { panel: 'router-response', message: 'trace:recap', details: { durationMs: 5200 } }] }
    const routing = { ...call, id: 'c2', callType: 'routing', purpose: 'llm', cost: 0.00005855, trace: [] }
    mockReadUsageRecords.mockResolvedValue([streamed, routing] as never)
    const out = JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary
    expect(out.response).toMatchObject({ totalMs: 5200, ttftMs: 1000, tokensPerSec: 64 })
    expect(out.request.estimate.partial).toBe(false)
    expect(out.cost).toMatchObject({ requestTotalUsd: 0.00005855, requestTotalExcludes: ['subscription'], requestTotalCalls: 2 })
    mockReadUsageRecords.mockResolvedValue([{ ...call, outputTokens: 192, latencyMs: 2028, ttftMs: 2028, tokensPerSec: 56837 }] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.response).toMatchObject({ tokensPerSec: null, tokensPerSecUnavailable: 'not_streamed', ttftUnavailable: 'not_streamed' })
  })

  it('the summary carries reasoning tokens, the answer first token and the reasoning time (ROUT-1330)', async () => {
    const reasoned = { ...call, outputTokens: 200, latencyMs: 6000, ttftMs: 500, answerTtftMs: 3500, outputChunks: 40, answerChunks: 10, reasoningTokens: 150, reasoningTokensSource: 'estimate',
      trace: [{ panel: 'request', message: 'request:received', details: { messageCount: 1, stream: true } }] }
    mockReadUsageRecords.mockResolvedValue([reasoned] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.response).toMatchObject({ ttftMs: 500, answerTtftMs: 3500, reasoningMs: 3000, reasoningTokens: 150, reasoningTokensSource: 'estimate' })
    mockReadUsageRecords.mockResolvedValue([{ ...reasoned, answerTtftMs: undefined, answerChunks: 0, reasoningTokens: undefined, reasoningTokensSource: undefined }] as never)
    const none = JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.response
    expect(none).toMatchObject({ answerTtftUnavailable: 'no_answer', reasoningMsUnavailable: 'no_answer' })
    expect(none).not.toHaveProperty('reasoningTokens')
  })

  it('an experiment call carries the experiment block; names only with experiments:read (ROUT-1304)', async () => {
    const exp = { id: 'e1', name: 'Prompt A vs B', rotation: 'round-robin', createdAt: call.timestamp, variants: [{ id: 'v-a', routerId: 'proj-1', name: 'Arm A' }], tokens: [] }
    mockReadConfig.mockImplementation(async (key: string) => (key === 'experiments' ? [exp] : []) as never)
    mockReadUsageRecords.mockResolvedValue([{ ...call, experimentId: 'e1', experimentVariantId: 'v-a', experimentPick: 'round_robin' }] as never)
    const canRead = mcpAuthContext({ permissions: ['report:read', 'experiments:read'] })
    const withRead = JSON.parse((await getCallTool.handler({ id: 'c1' }, canRead, noApi)).content[0]!.text).summary
    expect(withRead.experiment).toEqual({ id: 'e1', name: 'Prompt A vs B', variantId: 'v-a', variantName: 'Arm A', routerId: 'proj-1', pick: 'round_robin' })
    expect(withRead.decision.reason).not.toBe('experiment')
    const reportOnly = mcpAuthContext({ permissions: ['report:read'] })
    const out = JSON.parse((await getCallTool.handler({ id: 'c1' }, reportOnly, noApi)).content[0]!.text).summary
    expect(out.experiment).toEqual({ id: 'e1', variantId: 'v-a', routerId: 'proj-1', pick: 'round_robin' })
    mockReadConfig.mockReset()
  })

  it('the summary says whether the earlier reasoning was sent back or removed (ROUT-1046)', async () => {
    const sentBack = { panel: 'request', message: 'compat:reasoning-passback', details: { modelId: 'm', source: 'client', turns: 1 } }
    mockReadUsageRecords.mockResolvedValue([{ ...call, trace: [...call.trace, sentBack] }] as never)
    expect(JSON.parse((await run({ id: 'c1' })).content[0]!.text).summary.response.reasoningPassback).toEqual({ source: 'client', turns: 1 })
  })

  it('a call of a router the token cannot reach, an unknown id and a missing id are errors', async () => {
    mockReadUsageRecords.mockResolvedValue([{ ...call, routerId: 'other' }] as never)
    expect((await run({ id: 'c1' })).isError).toBe(true)
    expect((await run({ id: 'zzz' })).isError).toBe(true)
    expect((await run({})).isError).toBe(true)
  })
})

describe('permissions of the tools that carry billing (ROUT-1337)', () => {
  it('list_models and get_model need model:read, get_call needs report:read: a token without it is refused', () => {
    const ctx = (permissions: string[]) => ({ permissions, token: { ...TEST_MCP_TOKEN, permissions } }) as never
    for (const [tool, perm] of [[listModelsTool, 'model:read'], [getModelInstanceTool, 'model:read'], [getCallTool, 'report:read']] as const) {
      expect(toolAccess(tool, ctx([perm])).status).toBe('ok')
      expect(toolAccess(tool, ctx([])).status).toBe('no_permission')
    }
  })
})

describe('spend limit read tools (ROUT-1367)', () => {
  const answering = (status: number, body: unknown) => ({ request: vi.fn(async () => ({ status, body })) })
  const usage = [{ metric: 'cost', window: 'monthly', value: 10, current: 3, remaining: 7 }]

  it('are read tools gated on spend-groups:read', () => {
    for (const tool of [listSpendGroupsTool, listSpendLimitsTool, getSpendGroupDashboardTool]) {
      expect(tool).toMatchObject({ scope: 'read', permission: 'spend-groups:read' })
      expect(toolAccess(tool, mcpAuthContext({ permissions: ['spend-groups:read'] })).status).toBe('ok')
      expect(toolAccess(tool, mcpAuthContext({ permissions: ['router:read'] })).status).toBe('no_permission')
    }
  })

  it('list_spend_groups reads GET /api/spend-groups with the consumption', async () => {
    const api = answering(200, [{ id: 'g1', usage }])
    const res = await listSpendGroupsTool.handler({}, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/spend-groups')
    expect(JSON.parse(res.content[0]!.text)[0].usage[0]).toMatchObject({ current: 3, remaining: 7 })
  })

  it('list_spend_limits forwards the filters, view=all with includeInherited', async () => {
    const api = answering(200, [{ id: 'l1', usage }])
    const res = await listSpendLimitsTool.handler({ userId: 'u1', modelId: 'a/1', includeInherited: true }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/spend-limits', { query: { userId: 'u1', modelId: 'a/1', spendGroupId: undefined, view: 'all' } })
    expect(JSON.parse(res.content[0]!.text)[0].usage[0]).toMatchObject({ current: 3, remaining: 7 })
    await listSpendLimitsTool.handler({ includeInherited: false }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenLastCalledWith('GET', '/api/spend-limits', { query: { userId: undefined, modelId: undefined, spendGroupId: undefined, view: undefined } })
  })

  it('get_spend_group_dashboard reads the group trend, forwarding limit', async () => {
    const api = answering(200, { limits: [{ current: 3 }] })
    const res = await getSpendGroupDashboardTool.handler({ groupId: 'a b', limit: 1 }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/spend-groups/a%20b/dashboard', { query: { limit: '1' } })
    expect(JSON.parse(res.content[0]!.text).limits[0].current).toBe(3)
    await getSpendGroupDashboardTool.handler({ groupId: 'g1' }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenLastCalledWith('GET', '/api/spend-groups/g1/dashboard', { query: { limit: undefined } })
  })

  it.each([undefined, '', '.', '..', 3])('get_spend_group_dashboard refuses groupId %j without calling the API', async (groupId) => {
    const api = answering(200, {})
    const res = await getSpendGroupDashboardTool.handler({ groupId }, mcpAuthContext(), api as never)
    expect(res.isError).toBe(true)
    expect(api.request).not.toHaveBeenCalled()
  })

  it('carries the route refusal', async () => {
    const res = await listSpendLimitsTool.handler({}, mcpAuthContext(), answering(403, { error: 'forbidden', message: 'Required permission: spend-groups:read' }) as never)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toBe('403 forbidden: Required permission: spend-groups:read')
  })
})
