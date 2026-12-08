import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import type { AccessToken, RouterConfig, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  updateConfig: vi.fn(),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { readConfig, writeConfig, updateConfig } from '../config/loader.js'
import { ServiceContainer, type Token } from '../../core/index.js'
import {
  CATALOG,
  ROUTER,
  USAGE_TRACKER,
  BUDGET,
  OBSERVABILITY,
  CONFIG_STORE,
} from '../../core/tokens.js'
import { mcpModule } from './index.js'
import { mcpHttpRoutes } from './http.js'
import { hashToken } from '../tokens/tokens.js'

const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)

const ROUTER_CONFIG = {
  id: 'proj-1',
  name: 'Alpha',
  models: [{ modelId: 'openai/gpt-4o' }],
} as unknown as RouterConfig

const RAW_VIEWER = 'sk-rt-mcp-viewer-token'
const RAW_ADMIN = 'sk-rt-mcp-admin-token'
const RAW_ADMIN_WRITE = 'sk-rt-mcp-admin-write-token'
const RAW_EXPIRED = 'sk-rt-mcp-expired-token'

function mcpToken(id: string, raw: string, expiresAt?: string): AccessToken {
  return {
    id,
    name: id,
    audience: 'mcp',
    tokenHash: hashToken(raw),
    tokenSnippet: raw.substring(0, 14),
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(expiresAt ? { expiresAt } : {}),
  }
}

// Two users on built-in roles: viewer holds read permissions only, admin holds
// every permission. Auth is resolved for real, through the users config.
const USERS = [
  {
    id: 'user-viewer',
    email: 'viewer@routerly.ai',
    passwordHash: 'x',
    roleId: 'viewer',
    routerIds: ['proj-1'],
    accessTokens: [
      mcpToken('tok-viewer', RAW_VIEWER),
      mcpToken('tok-expired', RAW_EXPIRED, '2000-01-01T00:00:00.000Z'),
    ],
  },
  {
    id: 'user-admin',
    email: 'admin@routerly.ai',
    passwordHash: 'x',
    roleId: 'admin',
    routerIds: ['proj-1'],
    accessTokens: [
      mcpToken('tok-admin', RAW_ADMIN),
      { ...mcpToken('tok-admin-write', RAW_ADMIN_WRITE), permissions: ['router:write', 'token:write'] },
    ],
  },
] as unknown as UserConfig[]

/** Build a container with every service token present, then the full registry. */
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
  await app.register(mcpHttpRoutes)
  await app.ready()
  return app
}

/** Streamable HTTP requires both accept types and a JSON content type. */
const MCP_HEADERS = {
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
}

function rpc(method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id: 1, method, params }
}

async function post(token: string | null, body: object) {
  const app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: body,
  })
  await app.close()
  return res
}

beforeEach(() => {
  mockReadConfig.mockReset()
  mockWriteConfig.mockReset()
  mockWriteConfig.mockResolvedValue(undefined as never)
  vi.mocked(updateConfig).mockImplementation(async (_k, f) => f(USERS as never) as never)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'routers') return [ROUTER_CONFIG] as never
    if (key === 'users') return USERS as never
    return [] as never
  })
})

describe('mcpHttpRoutes auth', () => {
  it('rejects a request with no token (401)', async () => {
    const res = await post(null, rpc('tools/list'))
    expect(res.statusCode).toBe(401)
  })

  it('rejects an unknown token (401)', async () => {
    const res = await post('sk-rt-mcp-nope', rpc('tools/list'))
    expect(res.statusCode).toBe(401)
    expect(JSON.parse(res.body).message).toContain('Invalid MCP token')
  })

  it('rejects a router token, which is not an MCP token (401)', async () => {
    const res = await post('sk-rt-plain-router-token', rpc('tools/list'))
    expect(res.statusCode).toBe(401)
  })

  it('rejects an expired token (401)', async () => {
    const res = await post(RAW_EXPIRED, rpc('tools/list'))
    expect(res.statusCode).toBe(401)
    expect(JSON.parse(res.body).message).toContain('expired')
  })
})

describe('mcpHttpRoutes JSON-RPC', () => {
  it("lists only the tools the token owner's role permits (200)", async () => {
    const res = await post(RAW_VIEWER, rpc('tools/list'))
    expect(res.statusCode).toBe(200)
    const names = JSON.parse(res.body).result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('list_models')
    expect(names).toContain('list_routers')
    // Viewer holds no router:write / token:write, so no write tool is listed.
    expect(names).not.toContain('create_router_token')
    expect(names).not.toContain('update_router_config')
  })

  it('lists no write tool for an admin token without a scope (200)', async () => {
    const res = await post(RAW_ADMIN, rpc('tools/list'))
    const names = JSON.parse(res.body).result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('list_routers')
    expect(names).not.toContain('create_router_token')
  })

  it('lists the write tools for an admin token scoped to them (200)', async () => {
    const res = await post(RAW_ADMIN_WRITE, rpc('tools/list'))
    const names = JSON.parse(res.body).result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('create_router_token')
    expect(names).toContain('update_router_config')
    expect(names).not.toContain('toggle_model')
  })

  it('calls a read tool (list_models) (200)', async () => {
    const res = await post(RAW_VIEWER, rpc('tools/call', { name: 'list_models', arguments: {} }))
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.result.isError).toBeUndefined()
    expect(body.result.content[0].type).toBe('text')
  })

  it('returns an isError body (not an HTTP error) for a tool the role cannot use', async () => {
    const res = await post(
      RAW_VIEWER,
      rpc('tools/call', { name: 'update_router_config', arguments: { quotaPriority: true } }),
    )
    // HTTP call succeeds; the permission failure surfaces inside the JSON-RPC result.
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.result.isError).toBe(true)
    expect(body.result.content[0].text).toContain('router:write')
    expect(mockWriteConfig).not.toHaveBeenCalledWith('routers', expect.anything())
  })
})

// ROUT-1285: recent MCP SDKs and mcp-remote probe OAuth discovery endpoints
// after a 401 and open the browser when they get a live response. Routerly
// serves none, so each endpoint answers 404 with a stable code immediately.
const OAUTH_PROBE_ROUTES: Array<{ method: 'GET' | 'POST'; url: string }> = [
  { method: 'GET', url: '/.well-known/oauth-protected-resource' },
  { method: 'GET', url: '/.well-known/oauth-protected-resource/mcp' },
  { method: 'GET', url: '/.well-known/oauth-authorization-server' },
  { method: 'GET', url: '/.well-known/oauth-authorization-server/mcp' },
  { method: 'GET', url: '/.well-known/openid-configuration' },
  { method: 'GET', url: '/.well-known/openid-configuration/mcp' },
  { method: 'GET', url: '/mcp/.well-known/openid-configuration' },
  { method: 'GET', url: '/authorize' },
  { method: 'POST', url: '/token' },
  { method: 'POST', url: '/register' },
]

describe('mcpHttpRoutes explicit OAuth answers', () => {
  it.each(OAUTH_PROBE_ROUTES)('$method $url answers 404 mcp_oauth_unsupported JSON', async ({ method, url }) => {
    const container = await buildContainer()
    const app = Fastify({ logger: false })
    app.decorate('kernel', { container } as never)
    // A marked not-found handler proves the answer comes from the explicit
    // route, not from the global catch-all (passthroughHandler in the real app).
    const notFound = vi.fn(async (_req: unknown, reply: any) => reply.status(404).send({ marker: 'not-found-handler' }))
    app.setNotFoundHandler(notFound as never)
    await app.register(mcpHttpRoutes)
    await app.ready()

    const res = await app.inject({ method, url })
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/json')
    const body = JSON.parse(res.body)
    expect(body.error).toBe('mcp_oauth_unsupported')
    expect(body.message).toBeTruthy()
    expect(notFound).not.toHaveBeenCalled()
    await app.close()
  })

  it('keeps POST /mcp self-authentication unchanged (401 without token)', async () => {
    const res = await post(null, rpc('tools/list'))
    expect(res.statusCode).toBe(401)
    expect(JSON.parse(res.body).error).toBe('unauthorized')
  })
})
