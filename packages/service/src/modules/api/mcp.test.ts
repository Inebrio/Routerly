import { describe, it, expect, beforeEach, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Permission } from '@routerly/shared'
import { ServiceContainer, type Token } from '../../core/index.js'
import {
  CATALOG,
  ROUTER,
  USAGE_TRACKER,
  BUDGET,
  OBSERVABILITY,
  CONFIG_STORE,
} from '../../core/tokens.js'
import { mcpModule } from '../mcp/index.js'
import { mcpApiRoutes } from './mcp.js'
import { readConfig } from '../config/loader.js'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(async () => []), writeConfig: vi.fn(), updateConfig: vi.fn() }))

// Mutable per-test dashUser the fake preHandler injects (mirrors the JWT preHandler
// that populates req.dashUser inside apiRoutes in production).
let currentPermissions: Permission[] = ['model:read', 'router:read']
let currentUserId = 'u1'

/** Container with every backing service token present -> full tool registry. */
async function buildContainer(): Promise<ServiceContainer> {
  const rt = { container: new ServiceContainer(), events: { emit: () => {} } as never }
  await mcpModule.register(rt as never)
  const tokens: Token<unknown>[] = [CATALOG, ROUTER, USAGE_TRACKER, BUDGET, OBSERVABILITY, CONFIG_STORE]
  for (const t of tokens) rt.container.register(t, {} as never)
  await mcpModule.start?.(rt as never)
  return rt.container
}

async function buildApp(): Promise<FastifyInstance> {
  const container = await buildContainer()
  const app = Fastify({ logger: false })
  app.decorate('kernel', { container } as never)
  app.decorateRequest('dashUser', null)
  app.addHook('preHandler', async (req) => {
    req.dashUser = {
      id: currentUserId,
      email: 'u@example.com',
      roleId: 'r',
      permissions: currentPermissions,
      routerIds: null,
    }
  })
  await app.register(mcpApiRoutes)
  await app.ready()
  return app
}

beforeEach(() => {
  currentPermissions = ['model:read', 'router:read']
  currentUserId = 'u1'
})

describe('GET /api/me/mcp-tools', () => {
  it("returns only the tools the caller's permissions cover (200)", async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/me/mcp-tools' })
    await app.close()

    expect(res.statusCode).toBe(200)
    const body = res.json()
    const names = body.map((t: { name: string }) => t.name)
    expect(names).toContain('list_models')
    expect(names).toContain('list_routers')
    // No token:write / router:write held, so the write tools stay hidden.
    expect(names).not.toContain('create_router_token')
    expect(names).not.toContain('update_router_config')

    const entry = body.find((t: { name: string }) => t.name === 'list_models')
    expect(entry).toMatchObject({ name: 'list_models', scope: 'read', permission: 'model:read' })
    expect(typeof entry.description).toBe('string')
    expect(entry.sourceModule.length).toBeGreaterThan(0)
  })

  it('returns an empty list for a caller with no matching permission (200)', async () => {
    currentPermissions = ['user:read']
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/me/mcp-tools' })
    await app.close()

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })
})

describe('GET /api/me/mcp-tools effective list of one token (ROUT-1093)', () => {
  const all: Permission[] = ['router:read', 'router:write', 'token:write']
  async function get(query: string, tokens: object[]) {
    vi.mocked(readConfig).mockImplementation((async (key: string) =>
      key === 'users' ? [{ id: 'u1', email: 'u@example.com', roleId: 'admin', accessTokens: tokens }] : []) as never)
    currentPermissions = all
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: `/api/me/mcp-tools${query}` })
    await app.close()
    return res
  }
  const token = (over: object = {}) => ({ id: 't1', name: 'n', audience: 'mcp', ...over })
  const names = (res: { json(): any }) => res.json().map((t: { name: string }) => t.name)

  it('says which tokens can use each tool', async () => {
    const body = (await get('', [])).json()
    expect(body.find((t: any) => t.name === 'create_router_token').access).toBe('scoped-token')
    expect(body.find((t: any) => t.name === 'get_router_config').access).toBe('every-token')
  })

  it('an unscoped token gets the reads, plus what it keeps from before the upgrade', async () => {
    expect(names(await get('?tokenId=t1', [token()]))).not.toContain('create_router_token')
    const legacy = names(await get('?tokenId=t1', [token({ legacyWriteTools: ['create_router_token'] })]))
    expect(legacy).toContain('create_router_token')
    expect(legacy).not.toContain('update_router_config')
  })

  it('a scoped token gets only what its scope opens', async () => {
    expect(names(await get('?tokenId=t1', [token({ permissions: ['router:write'] })]))).toEqual(['clone_router', 'reorder_router_models', 'set_router_quota_last_resort', 'set_router_forward_unreadable', 'set_router_fixed_effort', 'set_router_quota_consumption_alert', 'set_usage_alerts', 'set_router_cache_settings', 'set_auxiliary_requests', 'set_routing_models', 'set_summary_fallback_models', 'set_inertia_policy', 'set_quota_throttle_policy', 'update_router_config', 'revert_config_change', 'set_router_profiles'])
  })

  it('404 for an unknown or non-MCP token, 422 for an expired one', async () => {
    const unknown = await get('?tokenId=nope', [token()])
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: 'token_not_found', message: 'Token not found: it may already be revoked.', params: {} }])
    expect((await get('?tokenId=t1', [token({ expiresAt: '2000-01-01T00:00:00.000Z' })])).json()).toEqual({ error: 'token_expired', message: 'This MCP token has expired: it can no longer use any tool', params: {} })
    expect((await get('?tokenId=t1', [token({ audience: 'api' })])).statusCode).toBe(404)
    expect((await get('?tokenId=t1', [token({ expiresAt: '2000-01-01T00:00:00.000Z' })])).json().error).toBe('token_expired')
  })
})
