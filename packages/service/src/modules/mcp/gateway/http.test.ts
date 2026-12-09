import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'
import type { McpGatewayConfig, UserConfig } from '@routerly/shared'

const db: Record<string, any> = {}
const activity: any[] = []
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(db[k] ?? [])),
  writeConfig: vi.fn(async (k: string, v: unknown) => { db[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { db[k] = structuredClone(await fn(structuredClone(db[k] ?? []))); return db[k] }),
}))
vi.mock('../../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../usage/activity.js', () => ({
  appendActivity: vi.fn(async (e: object) => { activity.push(e) }),
  readActivity: vi.fn(async () => activity),
}))

import { mcpGatewayHttpRoutes } from './http.js'
import { hashToken } from '../../tokens/tokens.js'

const RAW = `sk-rt-mcpgw-${'a'.repeat(64)}`
const RAW_EXPIRED = `sk-rt-mcpgw-${'b'.repeat(64)}`
const RAW_TOKEN = 'sk-rt-mcp-personal'
const RAW_TOKEN_NOUSE = 'sk-rt-mcp-viewer'
const H = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }
const tok = (raw: string, id: string, perms?: string[]) => ({ id, name: id, audience: 'mcp', tokenHash: hashToken(raw), tokenSnippet: raw.slice(0, 14), createdAt: 'x', ...(perms ? { permissions: perms } : {}) })

function gateway(over: Partial<McpGatewayConfig> = {}): McpGatewayConfig {
  return {
    id: 'main', label: 'Main', enabled: true, access: 'secrets', servers: ['demo'], exposes: { demo: ['echo'] }, createdAt: 'x',
    secrets: [
      { id: 's1', name: 'Claude', secretHash: hashToken(RAW), snippet: RAW.slice(0, 14), createdAt: 'x' },
      { id: 's2', name: 'Old', secretHash: hashToken(RAW_EXPIRED), snippet: RAW_EXPIRED.slice(0, 14), createdAt: 'x', expiresAt: '2000-01-01T00:00:00.000Z' },
    ], ...over,
  }
}

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  activity.length = 0
  db['mcpGateways'] = [gateway()]
  db['mcpServers'] = [{ id: 'demo', label: 'Demo', url: 'http://127.0.0.1:9/mcp', enabled: true, tools: { echo: { enabled: true, scope: 'read' } }, discovered: { at: 'x', tools: [{ name: 'echo', description: 'e', inputSchema: { type: 'object' } }] }, timeoutMs: 1000, maxResponseBytes: 1000, createdAt: 'x' }]
  db['roles'] = [{ id: 'r', name: 'R', permissions: ['mcpgw:use'] }, { id: 'v', name: 'V', permissions: ['mcpgw:read'] }]
  db['users'] = [
    { id: 'u1', email: 'a@x', roleId: 'r', accessTokens: [tok(RAW_TOKEN, 'tk1')] },
    { id: 'u2', email: 'b@x', roleId: 'v', accessTokens: [tok(RAW_TOKEN_NOUSE, 'tk2')] },
  ] as UserConfig[]
})

async function post(bearer: string | null, id = 'main') {
  const app = Fastify({ logger: false })
  await app.register(mcpGatewayHttpRoutes)
  await app.ready()
  const res = await app.inject({ method: 'POST', url: `/mcp/gateways/${id}`, headers: { ...H, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
  await app.close()
  return res
}
const names = (res: { body: string }) => (JSON.parse(res.body).result?.tools ?? []).map((t: { name: string }) => t.name)

describe('POST /mcp/gateways/:id', () => {
  it('a valid secret lists the exposed tools', async () => {
    const res = await post(RAW)
    expect(res.statusCode).toBe(200)
    expect(names(res)).toEqual(['demo__echo'])
  })

  it('no credential, a wrong one, an expired one, a router token: 401 in protocol format, same message', async () => {
    const bodies = new Set<string>()
    for (const b of [null, `sk-rt-mcpgw-${'c'.repeat(64)}`, RAW_EXPIRED, 'sk-rt-plain-router', 'garbage']) {
      const res = await post(b)
      expect(res.statusCode).toBe(401)
      expect(JSON.parse(res.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } })
      bodies.add(res.body)
    }
    expect(bodies.size).toBe(1)
  })

  it('revocation applies to the very next request (no cache)', async () => {
    expect((await post(RAW)).statusCode).toBe(200)
    db['mcpGateways'][0].secrets = db['mcpGateways'][0].secrets.filter((s: { id: string }) => s.id !== 's1')
    expect((await post(RAW)).statusCode).toBe(401)
  })

  it('a secret of another gateway does not open this one', async () => {
    db['mcpGateways'] = [gateway({ id: 'other', secrets: [] }), gateway()]
    expect((await post(RAW, 'other')).statusCode).toBe(401)
  })

  it('a personal MCP token works only with mcpgw:use, token scope included', async () => {
    expect(names(await post(RAW_TOKEN))).toEqual(['demo__echo'])
    expect((await post(RAW_TOKEN_NOUSE)).statusCode).toBe(401)
    db['users'][0].accessTokens[0].permissions = ['model:read']
    expect((await post(RAW_TOKEN)).statusCode).toBe(401)
  })

  it('no credential works only on an open gateway; a bad credential on an open gateway is still refused', async () => {
    expect((await post(null)).statusCode).toBe(401)
    db['mcpGateways'] = [gateway({ access: 'open' })]
    expect(names(await post(null))).toEqual(['demo__echo'])
    expect((await post('sk-rt-mcpgw-bad')).statusCode).toBe(401)
  })

  it('unknown and disabled gateways answer the same 404', async () => {
    db['mcpGateways'] = [gateway({ enabled: false, access: 'open' })]
    const a = await post(RAW)
    const b = await post(RAW, 'nope')
    expect([a.statusCode, b.statusCode]).toEqual([404, 404])
    expect(a.body).toBe(b.body)
  })

  it('updates lastUsedAt of the secret (at most once a minute) and never stores the value', async () => {
    const RAW3 = `sk-rt-mcpgw-${'d'.repeat(64)}`
    db['mcpGateways'][0].secrets.push({ id: 's3', name: 'Touch', secretHash: hashToken(RAW3), snippet: RAW3.slice(0, 14), createdAt: 'x' })
    await post(RAW3)
    await new Promise((r) => setTimeout(r, 20))
    expect(db['mcpGateways'][0].secrets.find((s: { id: string }) => s.id === 's3').lastUsedAt).toBeTruthy()
    expect(JSON.stringify(db['mcpGateways'])).not.toContain(RAW3)
  })
})
