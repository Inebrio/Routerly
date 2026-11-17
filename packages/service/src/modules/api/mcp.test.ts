import { describe, it, expect, vi, beforeEach } from 'vitest'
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
    expect(names).not.toContain('toggle_model')

    const entry = body.find((t: { name: string }) => t.name === 'list_models')
    expect(entry).toMatchObject({ name: 'list_models', scope: 'read', permission: 'model:read' })
    expect(typeof entry.description).toBe('string')
    expect(entry.sourceModule.length).toBeGreaterThan(0)
  })

  it('returns an empty list for a caller with no matching permission (200)', async () => {
    currentPermissions = ['audit:read']
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/me/mcp-tools' })
    await app.close()

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([])
  })
})
