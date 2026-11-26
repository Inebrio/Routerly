import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import Fastify from 'fastify'

// The real service code against the real test server of tools/mcp-echo-server (OAuth mode), config in memory.
const store: Record<string, any> = {}
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : k === 'mcpOauth' ? {} : []))),
  writeConfig: vi.fn(async (k: string, v: unknown) => { store[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const next = await fn(structuredClone(store[k] ?? (k === 'mcpOauth' ? {} : []))); store[k] = next; return next }),
  getOrCreateSecret: vi.fn(),
}))
vi.mock('../../auth/jwt.js', () => ({ createSessionToken: vi.fn(), verifyToken: vi.fn(() => ({ sub: 'u' })), generateRawToken: vi.fn() }))
vi.mock('../../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../lib/crypto-cred.js', () => ({ encryptCredential: (s: string) => `enc:${s}`, decryptCredential: (s: string) => s.replace(/^enc:/, '') }))

import { apiRoutes } from '../../api/api.js'
import { callUpstreamTool, discoverTools } from './upstream.js'
import { accessToken, disconnectOAuth, expiring, OAuthRequiredError } from './oauth.js'

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, () => { const p = (s.address() as AddressInfo).port; s.close(() => ok(p)) }) })

async function fixture(opts: { ttl?: number; dcr?: boolean } = {}) {
  const port = await freePort()
  // @ts-expect-error plain .mjs test server, no types
  const { oauthApp } = await import('../../../../../../tools/mcp-echo-server/oauth.mjs')
  const { Server: McpServer } = await import('@modelcontextprotocol/sdk/server/index.js')
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js')
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const app = oauthApp({
    port, ...opts, redirectUri: 'http://localhost:3000/api/mcp-servers/oauth/callback', log: () => {},
    handleMcp: async (req: any, res: any) => {
      if (req.method !== 'POST') return res.writeHead(405).end()
      const s = new McpServer({ name: 't', version: '1' }, { capabilities: { tools: {} } })
      s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
      s.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
      const t = new StreamableHTTPServerTransport({ enableJsonResponse: true })
      await s.connect(t as Parameters<typeof s.connect>[0])
      await t.handleRequest(req, res, req.body)
    },
  })
  const http: Server = await new Promise((ok) => { const h = app.listen(port, () => ok(h)) })
  const base = `http://localhost:${port}`
  return { url: `${base}/mcp`, stats: async () => (await (await fetch(`${base}/admin/stats`)).json()) as { issued: number; refreshes: number; revoked: number }, revokeAll: () => fetch(`${base}/admin/revoke-all`, { method: 'POST' }), close: () => new Promise((ok) => http.close(ok)) }
}

const server = (url: string, over: Record<string, unknown> = {}) => ({ id: 'demo', label: 'Demo', url, enabled: true, tools: {}, auth: { type: 'oauth' as const }, timeoutMs: 5000, maxResponseBytes: 1_000_000, createdAt: 'x', ...over })
const auth = { authorization: 'Bearer t' }
let app: ReturnType<typeof Fastify>
let fx: Awaited<ReturnType<typeof fixture>>

beforeAll(async () => { app = Fastify(); await app.register(apiRoutes); await app.ready() })
afterAll(async () => { await app.close() })
beforeEach(async () => {
  await fx?.close()
  fx = await fixture()
  for (const k of Object.keys(store)) delete store[k]
  store['users'] = [{ id: 'u', email: 'admin@x', roleId: 'r', routerIds: [] }]
  store['roles'] = [{ id: 'r', name: 'R', permissions: ['mcpgw:read', 'mcpgw:manage'] }]
  store['mcpServers'] = [server(fx.url)]
})

/** start → consent page → "Consenti"/"Nega" → the callback path the browser would reach. */
async function consent(allow = true) {
  const started = await app.inject({ method: 'POST', url: '/api/mcp-servers/demo/oauth/start', headers: auth })
  expect(started.statusCode).toBe(200)
  const page = await (await fetch(started.json().authorizationUrl)).text()
  const link = new RegExp(`id="${allow ? 'allow' : 'deny'}" href="([^"]+)"`).exec(page)![1]!
  const res = await fetch(new URL(link, fx.url), { redirect: 'manual' })
  const back = new URL(res.headers.get('location')!)
  return `${back.pathname}${back.search}`
}
const callback = async (url: string) => (await app.inject({ method: 'GET', url })).headers['location']
const connect = async () => expect(await callback(await consent())).toBe('/dashboard/mcp/servers/demo?oauth=connected')
const view = async () => (await app.inject({ method: 'GET', url: '/api/mcp-servers/demo', headers: auth })).json()
const age = (ms: number) => { const s = store['mcpOauth'].demo; s.issuedAt -= ms; s.expiresAt -= ms }

describe('MCP server OAuth', () => {
  it('signs in, calls with the token, and never shows it', async () => {
    expect((await view()).oauth).toEqual({ status: 'not_connected' })
    const before = await app.inject({ method: 'POST', url: '/api/mcp-servers/demo/discover', headers: auth })
    expect(before.json().error).toBe('mcp_server_oauth_required')
    await connect()
    expect((await discoverTools(server(fx.url))).map((t) => t.name)).toEqual(['echo'])
    const v = await view()
    expect(v.oauth).toMatchObject({ status: 'connected', connectedBy: 'admin@x', client: 'dynamic' })
    expect(JSON.stringify(v)).not.toMatch(/at-|rt-|accessToken/)
    expect(store['mcpOauth'].demo.accessToken).toMatch(/^enc:/)
  })

  it('refreshes once for concurrent calls near expiry, not before', async () => {
    await connect()
    await callUpstreamTool(server(fx.url), 'echo', {})
    expect((await fx.stats()).refreshes).toBe(0)
    age(3600_000 - 30_000)
    await Promise.all(Array.from({ length: 5 }, () => callUpstreamTool(server(fx.url), 'echo', {})))
    expect((await fx.stats()).refreshes).toBe(1)
  })

  it('uses a margin relative to the token lifetime', () => {
    const left = (life: number, remaining: number) => expiring({ issuedAt: 0, expiresAt: life * 1000 }, (life - remaining) * 1000)
    expect([left(20, 6), left(20, 5), left(120, 13), left(120, 12), left(3600, 61), left(3600, 60)]).toEqual([false, true, false, true, false, true])
  })

  it('asks to authorize again when the provider takes the access away', async () => {
    await connect()
    await fx.revokeAll()
    await expect(callUpstreamTool(server(fx.url), 'echo', {})).rejects.toBeInstanceOf(OAuthRequiredError)
    expect((await view()).oauth.status).toBe('reauth_required')
    expect(store['mcpOauth'].demo.accessToken).toBeUndefined()
  })

  it('drops a refresh that finishes after a disconnect', async () => {
    await connect()
    age(3600_000)
    const call = accessToken(server(fx.url))
    const failed = expect(call).rejects.toBeInstanceOf(OAuthRequiredError)
    await new Promise((r) => setImmediate(r))
    await disconnectOAuth(server(fx.url))
    await failed
    expect(store['mcpOauth']).toEqual({})
  })

  it('disconnect revokes at the provider; changing the URL or deleting the server forgets it', async () => {
    await connect()
    const res = await app.inject({ method: 'DELETE', url: '/api/mcp-servers/demo/oauth', headers: auth })
    expect(res.json()).toEqual({ remoteRevoked: true })
    expect((await fx.stats()).revoked).toBe(1)
    expect((await view()).oauth.status).toBe('not_connected')
    await connect()
    await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: auth, payload: { url: `${fx.url}?x=1` } })
    expect(store['mcpOauth']).toEqual({})
  })

  it('works with a hand-registered client when there is no dynamic registration', async () => {
    await fx.close()
    fx = await fixture({ dcr: false })
    store['mcpServers'] = [server(fx.url)]
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers/demo/oauth/start', headers: auth })
    expect(res.statusCode).toBe(422)
    expect(res.json().fields[0].path).toBe('auth.clientId')
    await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: auth, payload: { auth: { type: 'oauth', clientId: 'routerly-test', clientSecret: 'routerly-test-secret' } } })
    expect((await view()).auth).toEqual({ type: 'oauth', clientId: 'routerly-test', hasClientSecret: true })
    await connect()
    expect((await view()).oauth.client).toBe('manual')
  })

  it('refuses a replayed or unknown state, a denied consent and a user who lost the permission', async () => {
    const url = await consent()
    await callback(url)
    expect(await callback(url)).toBe('/dashboard/mcp/servers?oauth_error=state_invalid')
    expect(await callback('/api/mcp-servers/oauth/callback?state=nope&code=x')).toBe('/dashboard/mcp/servers?oauth_error=state_invalid')
    expect(await callback(await consent(false))).toBe('/dashboard/mcp/servers/demo?oauth_error=access_denied')
    const late = await consent()
    store['roles'] = [{ id: 'r', name: 'R', permissions: ['mcpgw:read'] }]
    expect(await callback(late)).toBe('/dashboard/mcp/servers/demo?oauth_error=forbidden')
  })

  it('does not accept an Authorization header together with OAuth, nor start with OAuth off', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: auth, payload: { headers: { authorization: 'Bearer x' } } })
    expect(res.json().fields[0].path).toBe('headers.authorization')
    await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: auth, payload: { auth: null } })
    const off = await app.inject({ method: 'POST', url: '/api/mcp-servers/demo/oauth/start', headers: auth })
    expect(off.json().error).toBe('mcp_server_oauth_not_configured')
  })
})
