import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod/v3'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { McpAuthContext, McpServerConfig, ActivityRecord } from '@routerly/shared'

const store: { mcpServers: McpServerConfig[] } = { mcpServers: [] }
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

import { callGatewayTool, listGatewayTools } from './gateway.js'
import { isPrivateAddress } from './ssrf.js'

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
    timeoutMs: 5000, maxResponseBytes: 1_000_000, allowPrivateNetwork: true, createdAt: 'x', ...over,
  }
}
const ctx = (permissions: string[] = ['mcpgw:use']) =>
  ({ user: { id: 'u1', email: 'u@x', roleId: 'r' }, permissions, routers: [], token: { id: 't1' } }) as unknown as McpAuthContext
const text = (r: { content?: unknown } | undefined) => ((r?.content as Array<{ text: string }>)?.[0]?.text) ?? ''

beforeEach(() => { activity.length = 0; store.mcpServers = [server()] })

describe('MCP gateway', () => {
  it('AC1: lists only enabled tools and proxies a call to the upstream, sending the stored header', async () => {
    expect((await listGatewayTools(ctx())).map((t) => t.name)).toEqual(['demo__echo', 'demo__big'])
    const res = await callGatewayTool('demo__echo', { text: 'hi' }, ctx())
    expect(text(res)).toBe('echo:hi')
    expect(res?.isError).toBeUndefined()
    expect(seenAuth).toBe('s3cret')
  })

  it('AC2: every call ends in an activity record with outcome and duration, never arguments', async () => {
    await callGatewayTool('demo__echo', { text: 'top-secret-arg' }, ctx())
    await callGatewayTool('demo__echo', { text: 1 }, ctx())
    expect(activity.map((a) => [a.serverId, a.name, a.outcome])).toEqual([['demo', 'demo__echo', 'success'], ['demo', 'demo__echo', 'blocked']])
    expect(typeof activity[0]!.durationMs).toBe('number')
    expect(JSON.stringify(activity)).not.toContain('top-secret-arg')
    expect(JSON.stringify(activity)).not.toContain('s3cret')
  })

  it('AC3: a token without mcpgw:use sees no gateway tool and cannot call one', async () => {
    expect(await listGatewayTools(ctx(['model:read']))).toEqual([])
    const res = await callGatewayTool('demo__echo', { text: 'x' }, ctx(['model:read']))
    expect(res?.isError).toBe(true)
    expect(text(res)).toContain('mcpgw:use')
    expect(activity[0]!.outcome).toBe('blocked')
  })

  it('refuses a tool that is not enabled, even when the upstream has it', async () => {
    const res = await callGatewayTool('demo__off', {}, ctx())
    expect(res?.isError).toBe(true)
    expect(activity[0]!.outcome).toBe('blocked')
  })

  it('AC4: the calls limit applies like on models: second call is refused with budget_exceeded', async () => {
    store.mcpServers = [server({ limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] })]
    expect((await callGatewayTool('demo__echo', { text: 'a' }, ctx()))?.isError).toBeUndefined()
    const second = await callGatewayTool('demo__echo', { text: 'b' }, ctx())
    expect(second?.isError).toBe(true)
    expect(text(second)).toContain('budget_exceeded')
    expect(activity.map((a) => a.outcome)).toEqual(['success', 'blocked'])
  })

  it('blocks a loopback upstream unless private networks are allowed (SSRF guard)', async () => {
    store.mcpServers = [server({ allowPrivateNetwork: false })]
    const res = await callGatewayTool('demo__echo', { text: 'a' }, ctx())
    expect(res?.isError).toBe(true)
    expect(activity[0]!.outcome).toBe('blocked')
  })

  it('rejects a response over the server cap, and reports an unreachable upstream as an error', async () => {
    store.mcpServers = [server({ maxResponseBytes: 1000 })]
    expect(text(await callGatewayTool('demo__big', {}, ctx()))).toContain('size limit')
    store.mcpServers = [server({ url: 'http://127.0.0.1:1/mcp', timeoutMs: 1000 })]
    const res = await callGatewayTool('demo__echo', { text: 'a' }, ctx())
    expect(res?.isError).toBe(true)
    expect(activity.at(-1)!.outcome).toBe('error')
  })

  it('ignores names that are not gateway tools', async () => {
    expect(await callGatewayTool('list_models', {}, ctx())).toBeUndefined()
    expect(await callGatewayTool('nope__echo', {}, ctx())).toBeUndefined()
  })

  it('classifies private addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) expect(isPrivateAddress(ip)).toBe(true)
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1']) expect(isPrivateAddress(ip)).toBe(false)
  })
})
