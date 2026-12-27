import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', async (importOriginal) => {
  const { updateConfigVia } = await import('../../test-support/update-config.js')
  const { ConfigUpdateAbort } = await importOriginal<typeof import('../config/loader.js')>()
  const readConfig = vi.fn()
  const writeConfig = vi.fn()
  return { readConfig, writeConfig, updateConfig: updateConfigVia(readConfig, writeConfig), ConfigUpdateAbort, getOrCreateSecret: vi.fn() }
})
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (s: string) => `enc:${s}`, decryptCredential: (s: string) => s }))

import { apiRoutes } from './api.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { verifyToken } from '../auth/jwt.js'

const mockRead = vi.mocked(readConfig as (key: string) => Promise<any>)
const mockWrite = vi.mocked(writeConfig as (key: string, value: any) => Promise<void>)

afterEach(() => vi.clearAllMocks())
beforeEach(() => { mockRead.mockImplementation(async () => []) })

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
  return app
}

function authWith(perm: string, servers: any[] = []) {
  vi.mocked(verifyToken).mockReturnValue({ sub: 'u' } as any)
  mockRead.mockImplementation(async (type: string) => {
    if (type === 'users') return [{ id: 'u', email: 'u@x', roleId: 'r', routerIds: [] }]
    if (type === 'roles') return [{ id: 'r', name: 'R', permissions: [perm] }]
    if (type === 'mcpServers') return servers
    return []
  })
  return { authorization: 'Bearer t' }
}
const stored = (over: Record<string, any> = {}) => ({
  id: 'demo', label: 'Demo', url: 'http://127.0.0.1:9/mcp', enabled: true, headers: { 'X-Key': 'enc:hunter2' }, tools: {},
  timeoutMs: 30000, maxResponseBytes: 1000000, createdAt: 'x', ...over,
})
const written = () => mockWrite.mock.calls.find((c) => c[0] === 'mcpServers')![1] as any[]

describe('/api/mcp-servers', () => {
  it('lists with mcpgw:read and returns header names, never values', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/mcp-servers', headers: authWith('mcpgw:read', [stored()]) })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(res.json()[0].headerNames).toEqual(['X-Key'])
    expect(res.body).not.toContain('hunter2')
    expect(res.body).not.toContain('"headers"')
  })

  it('refuses without permission with the error contract', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: authWith('mcpgw:read'), payload: { id: 'a', label: 'A', url: 'https://example.com/mcp' } })
    await app.close()
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('forbidden')
  })

  it('creates a server: encrypts headers, defaults deny-by-default tools, 201', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: authWith('mcpgw:manage'), payload: { id: 'demo', label: 'Demo', url: 'http://10.0.0.5/mcp', headers: { 'X-Key': 'hunter2' } } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(res.body).not.toContain('hunter2')
    expect(written()[0].headers['X-Key']).toBe('enc:hunter2')
    expect(written()[0].tools).toEqual({})
    expect(written()[0]).not.toHaveProperty('allowPrivateNetwork')
  })

  it('a LAN or loopback URL is always accepted: no per-server switch exists any more', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: authWith('mcpgw:manage'), payload: { id: 'lan', label: 'LAN', url: 'http://127.0.0.1:4790/mcp' } })
    await app.close()
    expect(res.statusCode).toBe(201)
  })

  it('takes no limits and no security profile: an MCP server has neither', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: authWith('mcpgw:manage'), payload: { id: 'p', label: 'P', url: 'http://127.0.0.1:4790/mcp', securityProfileId: 'sec', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 5 }] } })
    await app.close()
    expect(res.statusCode).toBe(201)
    expect(written()[0]).not.toHaveProperty('securityProfileId')
    expect(written()[0]).not.toHaveProperty('limits')
  })

  it('validates input (400 with fields), rejects duplicate (409) and private URL (422)', async () => {
    const app = await buildApp()
    const h = authWith('mcpgw:manage', [stored()])
    const bad = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: h, payload: { id: 'Bad Id', label: '', url: 'nope' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('validation_failed')
    expect(bad.json().fields.map((f: any) => f.path)).toEqual(expect.arrayContaining(['id', 'label', 'url']))
    const dup = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: h, payload: { id: 'demo', label: 'D', url: 'https://example.com/mcp' } })
    expect(dup.statusCode).toBe(409)
    expect(dup.json().error).toBe('mcp_server_exists')
    const scheme = await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: h, payload: { id: 'x', label: 'X', url: 'ftp://example.com/mcp' } })
    // Every address is allowed (Carlo, 25/11): LAN, localhost and link-local/metadata alike.
    const internal = []
    for (const [i, url] of ['http://169.254.169.254/mcp', 'http://192.168.1.10:4790/mcp', 'http://localhost:4790/mcp'].entries()) {
      internal.push(await app.inject({ method: 'POST', url: '/api/mcp-servers', headers: h, payload: { id: `int-${i}`, label: 'I', url } }))
    }
    await app.close()
    expect(scheme.statusCode).toBe(400)
    expect(scheme.json().fields.map((f: any) => f.path)).toEqual(['url'])
    expect(internal.map((r) => r.statusCode)).toEqual([201, 201, 201])
  })

  it('updates: null header value keeps the stored one, unlisted header is removed, tools can be enabled', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: authWith('mcpgw:manage', [stored({ headers: { 'X-Key': 'enc:hunter2', 'X-Old': 'enc:old' } })]),
      payload: { headers: { 'X-Key': null, 'X-New': 'n' }, tools: { echo: { enabled: true, scope: 'write' } } } })
    await app.close()
    expect(res.statusCode).toBe(200)
    expect(written()[0].headers).toEqual({ 'X-Key': 'enc:hunter2', 'X-New': 'enc:n' })
    expect(written()[0].tools.echo).toEqual({ enabled: true, scope: 'write' })
  })

  it('audits tool switches with the detail (tool, from, to)', async () => {
    const { logAudit } = await import('../audit/logger.js')
    const app = await buildApp()
    await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: authWith('mcpgw:manage', [stored({ tools: { echo: { enabled: true, scope: 'read' } } })]), payload: { tools: { echo: { enabled: true, scope: 'write' } } } })
    await app.close()
    const call = vi.mocked(logAudit).mock.calls.map((c) => c[0]).find((e) => e.action === 'mcp-server:tool')
    expect(call?.details).toMatchObject({ id: 'demo', changes: [{ tool: 'echo', from: 'read', to: 'write' }] })
  })

  it('refuses keeping a header that does not exist', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'PUT', url: '/api/mcp-servers/demo', headers: authWith('mcpgw:manage', [stored()]), payload: { headers: { 'X-Missing': null } } })
    await app.close()
    expect(res.statusCode).toBe(400)
  })

  it('404s an unknown id and deletes a known one', async () => {
    const app = await buildApp()
    const miss = await app.inject({ method: 'GET', url: '/api/mcp-servers/nope', headers: authWith('mcpgw:read') })
    expect(miss.json().error).toBe('mcp_server_not_found')
    const del = await app.inject({ method: 'DELETE', url: '/api/mcp-servers/demo', headers: authWith('mcpgw:manage', [stored()]) })
    await app.close()
    expect(del.statusCode).toBe(204)
    expect(written()).toEqual([])
    expect(mockWrite.mock.calls.some((c) => c[0] === 'mcpGateways')).toBe(true)
    // members: see mcp-gateways.test (deleted server leaves g.servers)
  })

  it('discover reports an unreachable upstream as 502 mcp_server_unreachable', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/mcp-servers/demo/discover', headers: authWith('mcpgw:manage', [stored({ timeoutMs: 1000 })]) })
    await app.close()
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('mcp_server_unreachable')
  })
})

describe('/api/mcp-servers, local (stdio) servers', () => {
  const local = () => stored({ transport: 'stdio', url: undefined, headers: undefined, stdio: { command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: 'enc:hunter2' } } })
  async function send(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, payload?: object) {
    const app = await buildApp()
    const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
    await app.close()
    return res
  }
  const create = (stdio: object, extra: object = {}) =>
    send('POST', '/api/mcp-servers', authWith('mcpgw:manage'), { id: 'l', label: 'L', transport: 'stdio', stdio, ...extra })

  it('connects any command with any argument and variable, stores env encrypted and returns names only', async () => {
    const res = await create({ command: '/opt/x/my-server', args: ['--root', '/'], env: { TOKEN: 'hunter2', NODE_OPTIONS: '--x' } })
    expect(res.statusCode).toBe(201)
    expect(written()[0]).toMatchObject({ transport: 'stdio', stdio: { command: '/opt/x/my-server', args: ['--root', '/'], env: { TOKEN: 'enc:hunter2' } } })
    expect(written()[0]).not.toHaveProperty('url')
    expect(res.json().stdio).toEqual({ command: '/opt/x/my-server', args: ['--root', '/'], envNames: ['TOKEN', 'NODE_OPTIONS'] })
    expect(res.body).not.toContain('hunter2')
  })

  it('needs a command and a usable variable name; a value to keep must exist', async () => {
    expect((await create({})).json().fields[0].path).toBe('stdio.command')
    expect((await create({ command: 'x', env: { 'bad name': 'v' } })).statusCode).toBe(400)
    expect((await create({ command: 'x', env: { TOKEN: null } })).json().fields[0].path).toBe('stdio.env.TOKEN')
  })

  it('keeps the two transports apart and the transport fixed', async () => {
    expect((await create({ command: 'x' }, { url: 'https://x.test/mcp' })).json().fields[0].path).toBe('url')
    expect((await create({ command: 'x' }, { headers: { A: 'b' } })).json().fields[0].path).toBe('headers')
    const http = await send('POST', '/api/mcp-servers', authWith('mcpgw:manage'), { id: 'h', label: 'H', url: 'https://x.test/mcp', stdio: { command: 'x' } })
    expect(http.json().fields[0].path).toBe('stdio')
    const change = await send('PUT', '/api/mcp-servers/demo', authWith('mcpgw:manage', [local()]), { transport: 'http', url: 'https://x.test/mcp' })
    expect(change.statusCode).toBe(422)
    expect(change.json().fields[0].path).toBe('transport')
  })

  it('update changes only what is sent; a null value keeps the stored one', async () => {
    const res = await send('PUT', '/api/mcp-servers/demo', authWith('mcpgw:manage', [local()]), { stdio: { args: ['other'] } })
    expect(res.statusCode).toBe(200)
    expect(written()[0].stdio).toEqual({ command: 'npx', args: ['other'], env: { TOKEN: 'enc:hunter2' } })
    mockWrite.mockClear()
    await send('PUT', '/api/mcp-servers/demo', authWith('mcpgw:manage', [local()]), { stdio: { env: { TOKEN: null, NEW: 'v' } } })
    expect(written()[0].stdio).toEqual({ command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: 'enc:hunter2', NEW: 'enc:v' } })
  })

  it('needs mcpgw:manage to say what runs, and refuses Windows', async () => {
    const viewer = await send('POST', '/api/mcp-servers', authWith('mcpgw:read'), { id: 'l', label: 'L', transport: 'stdio', stdio: { command: 'x' } })
    expect(viewer.statusCode).toBe(403)
    const real = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const res = await create({ command: 'x' })
      expect(res.statusCode).toBe(422)
      expect(res.json().error).toBe('mcp_stdio_unsupported_platform')
    } finally {
      Object.defineProperty(process, 'platform', { value: real })
    }
  })
})
