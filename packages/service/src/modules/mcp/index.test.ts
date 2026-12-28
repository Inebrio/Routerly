import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('./gateway/migrate.js', () => ({ migrateMcpGateway: vi.fn() }))
vi.mock('../config/loader.js', async () => {
  const { updateConfigVia } = await import('../../test-support/update-config.js')
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  return { readConfig, writeConfig, updateConfig: updateConfigVia(readConfig, writeConfig) }
})

import { ServiceContainer, EventBus, type Token } from '../../core/index.js'
import {
  MCP_TOOLS,
  CATALOG,
  ROUTER,
  USAGE_TRACKER,
  BUDGET,
  OBSERVABILITY,
  CONFIG_STORE,
  RESILIENCE_STORE,
} from '../../core/tokens.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { mcpModule } from './index.js'
import { PRODUCT_VERSION } from '../../core/version.js'

const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)

function runtime() {
  return { container: new ServiceContainer(), events: new EventBus() }
}

// The gate only reads container.has(token); the bound value is never used, so a
// minimal stub cast is enough to mark a token present.
function present(rt: ReturnType<typeof runtime>, ...tokens: Token<unknown>[]) {
  for (const t of tokens) rt.container.register(t, {} as never)
}

afterEach(() => {
  mockReadConfig.mockReset()
  mockWriteConfig.mockReset()
})

describe('mcp module', () => {
  it('has the frozen manifest', () => {
    expect(mcpModule.manifest.id).toBe('mcp')
    expect(mcpModule.manifest.version).toBe(PRODUCT_VERSION)
  })

  it('register() binds an empty MCP_TOOLS registry into the container', async () => {
    const rt = runtime()
    await mcpModule.register(rt)
    const registry = rt.container.resolve(MCP_TOOLS)
    expect(registry.ordered()).toEqual([])
  })

  it('start() on a container with no service tokens contributes no built-in tools', async () => {
    const rt = runtime()
    await mcpModule.register(rt)
    await mcpModule.start?.(rt)
    expect(rt.container.resolve(MCP_TOOLS).ordered()).toEqual([])
  })

  it('start() contributes only tools whose required token is present', async () => {
    const rt = runtime()
    await mcpModule.register(rt)
    // CATALOG present but OBSERVABILITY absent.
    present(rt, CATALOG)
    await mcpModule.start?.(rt)

    const registry = rt.container.resolve(MCP_TOOLS)
    expect(registry.get('list_models')).toBeDefined()
    expect(registry.get('get_model')).toBeDefined()
    expect(registry.get('get_metrics_snapshot')).toBeUndefined()
    expect(registry.get('route_preview')).toBeUndefined()
  })

  it('start() contributes every built-in tool when all required tokens are present', async () => {
    const rt = runtime()
    await mcpModule.register(rt)
    present(rt, CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE, RESILIENCE_STORE)
    await mcpModule.start?.(rt)

    const registry = rt.container.resolve(MCP_TOOLS)
    const names = registry.ordered().map((t) => t.name).sort()
    expect(names).toEqual(
      [
        'list_models',
        'get_model',
        'test_model',
        'route_preview',
        'get_usage_summary',
        'get_call',
        'get_budget_status',
        'get_metrics_snapshot',
        'get_model_health',
        'list_routers',
        'get_router',
        'get_router_config',
        'list_profiles',
        'get_profile',
        'create_router_token',
        'clone_router',
        'clone_experiment',
        'create_experiment_token',
        'reorder_router_models',
        'set_router_quota_last_resort',
        'set_router_forward_unreadable',
        'set_router_fixed_effort',
        'list_connections',
        'get_connection_quota',
        'set_connection_quota_cost',
        'set_connection_quota_alerts',
        'refresh_connection_quota',
        'set_quota_provider',
        'resume_connection',
        'set_quota_weights',
        'set_model_kind',
        'set_model_price_schedule',
        'set_model_thinking',
        'detect_model_reasoning',
        'set_profile_policy',
        'get_quota_consumption',
        'list_requests',
        'list_errors',
        'list_timeline',
        'get_request',
        'set_router_quota_consumption_alert',
        'set_usage_alerts',
        'get_router_cache_settings',
        'set_router_cache_settings',
        'set_auxiliary_requests',
        'get_router_routing',
        'set_routing_models',
        'set_summary_fallback_models',
        'set_inertia_policy',
        'set_quota_throttle_policy',
        'update_router_config',
        'set_router_profiles',
        'update_profile',
        'list_config_changes',
        'revert_config_change',
        'get_settings',
        'update_settings',
        'list_experiments',
        'get_experiment_metrics',
        'export_config',
        'preview_config_import',
        'apply_config_import',
        'list_spend_groups',
        'get_spend_group_dashboard',
        'list_spend_limits',
        'set_spend_limit',
        'delete_spend_limit',
      ].sort(),
    )
  })

  it('migrate() strips the retired mcp permissions from stored custom roles', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'custom', name: 'Custom', permissions: ['router:read', 'mcp:read', 'mcp:manage'] },
      { id: 'other', name: 'Other', permissions: ['report:read'] },
    ] as never)
    mockWriteConfig.mockResolvedValue(undefined as never)

    await mcpModule.migrate?.()

    expect(mockWriteConfig).toHaveBeenCalledOnce()
    const [key, written] = mockWriteConfig.mock.calls[0]!
    expect(key).toBe('roles')
    expect(written).toEqual([
      { id: 'custom', name: 'Custom', permissions: ['router:read'] },
      { id: 'other', name: 'Other', permissions: ['report:read'] },
    ])
  })

  it('migrate() writes nothing when no stored role carries them', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'custom', name: 'Custom', permissions: ['router:read'] },
    ] as never)

    await mcpModule.migrate?.()

    expect(mockWriteConfig).not.toHaveBeenCalled()
  })
})
