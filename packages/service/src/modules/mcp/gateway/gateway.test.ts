import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod/v3'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { McpGatewayConfig, McpServerConfig, ActivityRecord, UserConfig } from '@routerly/shared'

const store: { mcpServers: McpServerConfig[]; profiles: unknown[] } = { mcpServers: [], profiles: [] }
const activity: ActivityRecord[] = []
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => (store as Record<string, unknown>)[k] ?? []),
  writeConfig: vi.fn(),
}))
vi.mock('../../usage/activity.js', () => ({
  appendActivity: vi.fn(async (e: object) => { activity.push({ id: String(activity.length), timestamp: new Date().toISOString(), ...e } as ActivityRecord) }),
  readActivity: vi.fn(async () => activity),
}))
vi.mock('../../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../lib/crypto-cred.js', () => ({ encryptCredential: (s: string) => `enc:${s}`, decryptCredential: (s: string) => s.replace(/^enc:/, '') }))

import { callGatewayTool, listGatewayTools, secretUsage, type GatewayCaller } from './gateway.js'

let upstream: HttpServer
let url = ''
let seenAuth: string | undefined

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    seenAuth = req.headers['x-upstream-key'] as string | undefined
    const mcp = new McpServer({ name: 'fixture', version: '1.0.0' })
    // cast: il SDK risolve un altro zod (3.x) e l'inferenza generica va in loop nel typecheck
    const register = mcp.registerTool.bind(mcp) as (n: string, c: object, h: (a: { text?: string }) => Promise<object>) => unknown
    register('echo', { description: 'Echo text', inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }))
    register('big', { description: 'Big answer', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'x'.repeat(5000) }] }))
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true })
    await mcp.connect(transport as Parameters<typeof mcp.connect>[0])
    let body = ''
    for await (const c of req) body += c
    await transport.handleRequest(req, res, JSON.parse(body))
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`
})
afterAll(() => new Promise<void>((r) => upstream.close(() => r())))

const ECHO_SCHEMA = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
function server(over: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'demo', label: 'Demo', url, enabled: true, headers: { 'X-Upstream-Key': 'enc:s3cret' },
    tools: { echo: { enabled: true, scope: 'read' }, big: { enabled: true, scope: 'read' } },
    discovered: { at: 'x', tools: [{ name: 'echo', inputSchema: ECHO_SCHEMA }, { name: 'big', inputSchema: { type: 'object' } }, { name: 'off', inputSchema: { type: 'object' } }] },
    timeoutMs: 5000, maxResponseBytes: 1_000_000, securityProfileId: null, createdAt: 'x', ...over,
  }
}
const gw = (over: Partial<McpGatewayConfig> = {}): McpGatewayConfig => ({ id: 'main', label: 'Main', enabled: true, access: 'secrets', exposes: { demo: ['echo', 'big'] }, secrets: [], createdAt: 'x', ...over })
const secret = (over: object = {}): GatewayCaller => ({ kind: 'secret', secret: { id: 's1', name: 'client', secretHash: 'h', snippet: 'sk-rt-mcpgw-', createdAt: 'x', ...over } })
const user = (permissions: string[] = ['mcpgw:use']): GatewayCaller => ({ kind: 'user', user: { id: 'u1', email: 'u@x' } as UserConfig, tokenId: 't1', permissions: permissions as never })
const anon: GatewayCaller = { kind: 'anonymous' }
const text = (r: { content?: unknown } | undefined) => ((r?.content as Array<{ text: string }>)?.[0]?.text) ?? ''
const call = (caller: GatewayCaller, name: string, args: unknown, g = gw()) => callGatewayTool(g, caller, name, args)

beforeEach(() => { activity.length = 0; store.mcpServers = [server()]; store.profiles = [] })

describe('MCP gateway', () => {
  it('AC1: lists only exposed and enabled tools and proxies a call, sending the stored header', async () => {
    expect((await listGatewayTools(gw(), secret())).map((t) => t.name)).toEqual(['demo__echo', 'demo__big'])
    const res = await call(secret(), 'demo__echo', { text: 'hi' })
    expect(text(res)).toBe('echo:hi')
    expect(res.isError).toBeUndefined()
    expect(seenAuth).toBe('s3cret')
  })

  it('a tool switched on at the server but not exposed by the gateway is neither listed nor callable', async () => {
    const g = gw({ exposes: { demo: ['echo'] } })
    expect((await listGatewayTools(g, secret())).map((t) => t.name)).toEqual(['demo__echo'])
    expect((await call(secret(), 'demo__big', {}, g)).isError).toBe(true)
    expect(activity[0]!.outcome).toBe('blocked')
  })

  it('a secret scope narrows the gateway; a server removed from exposure disappears', async () => {
    const c = secret({ scope: { demo: ['echo'] } })
    expect((await listGatewayTools(gw(), c)).map((t) => t.name)).toEqual(['demo__echo'])
    expect((await call(c, 'demo__big', {})).isError).toBe(true)
    expect(await listGatewayTools(gw({ exposes: {} }), secret())).toEqual([])
  })

  it('AC2: every call ends in an activity record with outcome, duration, gateway and caller, never arguments or the secret', async () => {
    await call(secret(), 'demo__echo', { text: 'top-secret-arg' })
    await call(secret(), 'demo__echo', { text: 1 })
    await call(anon, 'demo__echo', { text: 'x' }, gw({ access: 'open' }))
    expect(activity.map((a) => [a.gatewayId, a.name, a.outcome, a.secretName ?? (a.anonymous ? 'anon' : '')])).toEqual([
      ['main', 'demo__echo', 'success', 'client'], ['main', 'demo__echo', 'blocked', 'client'], ['main', 'demo__echo', 'success', 'anon']])
    expect(typeof activity[0]!.durationMs).toBe('number')
    expect(JSON.stringify(activity)).not.toContain('top-secret-arg')
    expect(JSON.stringify(activity)).not.toContain('s3cret')
    expect(JSON.stringify(activity)).not.toContain('"h"')
  })

  it('AC3: a personal token without mcpgw:use sees no tool and cannot call one', async () => {
    expect(await listGatewayTools(gw(), user(['model:read']))).toEqual([])
    const res = await call(user(['model:read']), 'demo__echo', { text: 'x' })
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('mcpgw:use')
    expect(activity[0]!.outcome).toBe('blocked')
    expect(activity[0]!.userId).toBe('u1')
  })

  it('refuses a tool the server has not switched on, even when exposed and discovered', async () => {
    const res = await call(secret(), 'demo__off', {}, gw({ exposes: { demo: ['off', 'echo'] } }))
    expect(res.isError).toBe(true)
    expect(activity[0]!.outcome).toBe('blocked')
  })

  it('AC4: the server calls limit blocks the second call with budget_exceeded', async () => {
    store.mcpServers = [server({ limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] })]
    expect((await call(secret(), 'demo__echo', { text: 'a' })).isError).toBeUndefined()
    const second = await call(secret(), 'demo__echo', { text: 'b' })
    expect(text(second)).toContain('budget_exceeded')
    expect(activity.map((a) => a.outcome)).toEqual(['success', 'blocked'])
  })

  it('AC4: a secret limit counts only that secret; the tighter of server and secret wins', async () => {
    const limited = secret({ limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] })
    expect((await call(limited, 'demo__echo', { text: 'a' })).isError).toBeUndefined()
    expect(text(await call(limited, 'demo__echo', { text: 'b' }))).toContain('budget_exceeded')
    // another secret is not affected by the first one's count
    expect((await call(secret({ id: 's2', name: 'other' }), 'demo__echo', { text: 'c' })).isError).toBeUndefined()
  })

  const daily = (value: number) => [{ metric: 'calls', windowType: 'period', period: 'daily', value }]

  it('a burst of parallel calls cannot pass a limit (ROUT-828)', async () => {
    const caller = secret({ id: 'burst', limits: daily(3) })
    const results = await Promise.all(Array.from({ length: 10 }, () => call(caller, 'demo__echo', { text: 'a' })))
    expect(results.filter((r) => !r.isError)).toHaveLength(3)
    expect(results.filter((r) => text(r).startsWith('budget_exceeded'))).toHaveLength(7)
    expect(activity.filter((a) => a.outcome === 'success')).toHaveLength(3)
  })

  it('upstream errors and withheld results count, refused calls do not; the message and usage say when it resets (ROUT-828)', async () => {
    const s = (caller: GatewayCaller) => (caller as Extract<GatewayCaller, { kind: 'secret' }>).secret
    const caller = secret({ id: 'cnt', limits: daily(2) })
    store.mcpServers = [server({ url: 'http://127.0.0.1:1/mcp', timeoutMs: 1000 })]
    await call(caller, 'demo__echo', { text: 'a' }) // error: counts
    await call(caller, 'demo__nope', {}) // blocked: does not
    expect((await secretUsage([s(caller)])).get('cnt')).toMatchObject([{ metric: 'calls', window: 'daily', value: 2, current: 1, remaining: 1 }])
    store.profiles = [{ id: 'sec', kind: 'security', version: 1, label: 'S', builtin: false, guardrails: { rules: [{ type: 'regex', target: 'response', block: true, config: { patterns: ['echo:leak'] } }] }, pii: { policies: [] } }]
    store.mcpServers = [server({ securityProfileId: 'sec' })]
    await call(caller, 'demo__echo', { text: 'leak' }) // withheld result: reached the upstream
    expect(text(await call(caller, 'demo__echo', { text: 'a' }))).toMatch(/^budget_exceeded: secret "client" calls limit reached \(2\/2 per daily, resets \d{4}-\d\d-\d\dT/)
    expect((await secretUsage([s(caller)])).get('cnt')![0]).toMatchObject({ current: 2, remaining: 0 })
  })

  it('a rolling window lets calls through again once it has passed (ROUT-828)', async () => {
    const caller = secret({ id: 'roll', limits: [{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'minute', value: 1 }] })
    await call(caller, 'demo__echo', { text: 'a' })
    expect((await call(caller, 'demo__echo', { text: 'b' })).isError).toBe(true)
    activity[0]!.timestamp = new Date(Date.now() - 61_000).toISOString()
    expect((await call(caller, 'demo__echo', { text: 'c' })).isError).toBeUndefined()
  })

  it('rejects a response over the server cap, and reports an unreachable upstream as an error', async () => {
    store.mcpServers = [server({ maxResponseBytes: 1000 })]
    expect(text(await call(secret(), 'demo__big', {}))).toContain('size limit')
    store.mcpServers = [server({ url: 'http://127.0.0.1:1/mcp', timeoutMs: 1000 })]
    expect((await call(secret(), 'demo__echo', { text: 'a' })).isError).toBe(true)
    expect(activity.at(-1)!.outcome).toBe('error')
  })

  it('security profile: regex blocks an argument or a result, PII passes in clear, a deleted profile blocks', async () => {
    store.profiles = [{ id: 'sec', kind: 'security', version: 1, label: 'S', builtin: false,
      guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['forbidden'] } },
        { type: 'regex', target: 'response', block: true, config: { patterns: ['echo:leak'] } }, { type: 'topic', target: 'both', config: {} }] },
      pii: { policies: [{ target: 'both', entities: ['EMAIL'], mode: 'redact' }] } }]
    store.mcpServers = [server({ securityProfileId: 'sec' })]
    const blocked = await call(secret(), 'demo__echo', { text: 'a forbidden word' })
    expect(blocked.isError).toBe(true)
    expect(activity[0]).toMatchObject({ outcome: 'blocked', security: { profileId: 'sec', request: 'blocked' } })
    // PII policies do not apply to MCP (Carlo, 25/11): the e-mail reaches the tool and comes back in clear.
    const ok = await call(secret(), 'demo__echo', { text: 'write to me@example.com' })
    expect(text(ok)).toBe('echo:write to me@example.com')
    expect(activity[1]!.security).toMatchObject({ request: 'passed', response: 'passed' })
    const leak = await call(secret(), 'demo__echo', { text: 'leak' })
    expect(leak.isError).toBe(true)
    expect(activity[2]).toMatchObject({ outcome: 'blocked', security: { request: 'passed', response: 'blocked' } })
    store.mcpServers = [server({ securityProfileId: 'gone' })]
    const missing = await call(secret(), 'demo__echo', { text: 'a' })
    expect(text(missing)).toContain('non trovato')
  })

  it('a tool-level profile replaces the server one', async () => {
    store.profiles = [{ id: 'strict', kind: 'security', version: 1, label: 'S', builtin: false, guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['nope'] } }] }, pii: { policies: [] } }]
    store.mcpServers = [server({ tools: { echo: { enabled: true, scope: 'read', securityProfileId: 'strict' }, big: { enabled: true, scope: 'read' } } })]
    expect((await call(secret(), 'demo__echo', { text: 'nope' })).isError).toBe(true)
  })
})
