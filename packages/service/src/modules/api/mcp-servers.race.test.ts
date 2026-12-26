import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile } from 'node:fs/promises'

vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { encryptCredential, loadCredentialKey } from '../../lib/crypto-cred.js'
import { verifyToken } from '../auth/jwt.js'
import { apiRoutes } from './api.js'
import { accessToken } from '../mcp/gateway/oauth.js'

// Real-filesystem proof (RLY-632): every write of mcp-servers.json reads, checks and writes under the file lock.
const servers: Server[] = []
let app: FastifyInstance
beforeEach(async () => {
  await initConfigDirs()
  await loadCredentialKey()
  await writeConfig('users', [
    { id: 'admin', email: 'admin@x', passwordHash: 'x', roleId: 'r', routerIds: [] },
    { id: 'viewer', email: 'viewer@x', passwordHash: 'x', roleId: 'ro', routerIds: [] },
  ] as never)
  await writeConfig('roles', [
    { id: 'r', name: 'R', permissions: ['mcpgw:read', 'mcpgw:manage'] },
    { id: 'ro', name: 'RO', permissions: ['mcpgw:read'] },
  ] as never)
  for (const [key, empty] of [['audit', []], ['mcpServers', []], ['mcpGateways', []], ['mcpOauth', {}]] as const) await writeConfig(key, empty as never)
  vi.mocked(verifyToken).mockImplementation((token: string) => ({ sub: token }) as never)
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(async () => {
  await app.close()
  for (const s of servers.splice(0)) { s.closeAllConnections(); s.close() }
})

const send = (method: 'PUT' | 'POST' | 'DELETE', url: string, payload?: object, user = 'admin') =>
  app.inject({ method, url, headers: { authorization: `Bearer ${user}` }, ...(payload ? { payload } : {}) })
const create = (id: string, over: object = {}) => send('POST', '/api/mcp-servers', { id, label: id, url: 'http://127.0.0.1:9/mcp', ...over })
const gateway = (id: string, members: string[]) => send('POST', '/api/mcp-gateways', { id, label: id, servers: members })
const list = () => readConfig('mcpServers')

async function listen(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handle)
  servers.push(server)
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** An MCP server with one tool that answers `tools/list` only once `release()` is called. */
async function slowUpstream() {
  let release!: () => void
  let asked!: () => void
  const gate = new Promise<void>((ok) => { release = ok })
  const listing = new Promise<void>((ok) => { asked = ok })
  const base = await listen((req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      const msg = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } }
      if (msg.id === undefined) { res.writeHead(202).end(); return }
      let result: object = { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } }
      if (msg.method === 'tools/list') {
        asked()
        await gate
        result = { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    })
  })
  return { url: `${base}/mcp`, listing, release }
}

const authorization = (revocationEndpoint: string) => ({
  authorizationServerUrl: revocationEndpoint, metadata: { issuer: revocationEndpoint, revocation_endpoint: revocationEndpoint },
  client: { id: 'c', dynamic: true }, accessToken: encryptCredential('at-old'), refreshToken: encryptCredential('rt-old'),
  issuedAt: Date.now(), expiresAt: Date.now() + 3_600_000, generation: 'g', status: 'connected',
  connectedAt: 'x', connectedBy: { id: 'admin', email: 'admin@x' },
})

describe('mcp-servers.json - concurrent writes', () => {
  it('keeps all of 8 servers created at once', async () => {
    const res = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`s${i}`)))
    expect(res.map((r) => r.statusCode)).toEqual(Array(8).fill(201))
    expect(await list()).toHaveLength(8)
  })

  it('creates one server when 8 ask for the same id', async () => {
    const res = await Promise.all(Array.from({ length: 8 }, () => create('same')))
    expect(res.map((r) => r.statusCode).sort()).toEqual([201, ...Array(7).fill(409)])
    expect(res.find((r) => r.statusCode === 409)!.json().error).toBe('mcp_server_exists')
    expect(await list()).toHaveLength(1)
  })

  it('keeps the edit of one server and the deletion of another, also with a gateway saved at the same time', async () => {
    await create('keep')
    await create('gone')
    await gateway('g1', ['keep', 'gone'])
    await gateway('g2', ['keep'])
    const res = await Promise.all([
      send('PUT', '/api/mcp-servers/keep', { label: 'Renamed' }),
      send('DELETE', '/api/mcp-servers/gone'),
      send('PUT', '/api/mcp-gateways/g2', { servers: ['keep', 'gone'] }),
      send('PUT', '/api/mcp-gateways/g1', { label: 'G1' }),
      send('PUT', '/api/mcp-gateways/g2/servers/gone'),
      gateway('g3', ['gone']),
    ])
    expect(res.slice(0, 2).map((r) => r.statusCode)).toEqual([200, 204])
    expect((await list()).map((s) => [s.id, s.label])).toEqual([['keep', 'Renamed']])
    for (const g of await readConfig('mcpGateways')) expect(g.servers).not.toContain('gone')
  })

  it('keeps two concurrent changes of one gateway', async () => {
    await create('a')
    await gateway('g', [])
    await Promise.all([send('PUT', '/api/mcp-gateways/g/servers/a'), send('PUT', '/api/mcp-gateways/g', { label: 'New' })])
    const [g] = await readConfig('mcpGateways')
    expect([g!.label, g!.servers]).toEqual(['New', ['a']])
  })

  it('a slow discovery does not undo an edit made meanwhile', async () => {
    const up = await slowUpstream()
    await create('slow', { url: up.url })
    const discovery = send('POST', '/api/mcp-servers/slow/discover')
    await up.listing
    expect((await send('PUT', '/api/mcp-servers/slow', { label: 'Edited' })).statusCode).toBe(200)
    up.release()
    const res = await discovery
    expect(res.statusCode).toBe(200)
    expect(res.json().label).toBe('Edited')
    const [s] = await list()
    expect([s!.label, s!.discovered!.tools.map((t) => t.name)]).toEqual(['Edited', ['echo']])
  })

  it('a slow discovery does not bring back a deleted server', async () => {
    const up = await slowUpstream()
    await create('slow', { url: up.url })
    const discovery = send('POST', '/api/mcp-servers/slow/discover')
    await up.listing
    expect((await send('DELETE', '/api/mcp-servers/slow')).statusCode).toBe(204)
    up.release()
    const res = await discovery
    expect([res.statusCode, res.json().error]).toEqual([404, 'mcp_server_not_found'])
    expect(await list()).toEqual([])
  })

  it('forgets the old authorization before the new address is published, and a silent authorization server blocks nothing', async () => {
    let revoking!: () => void
    const asked = new Promise<void>((ok) => { revoking = ok })
    const silent = await listen(() => revoking())
    await create('o', { auth: { type: 'oauth' }, timeoutMs: 1500 })
    await writeConfig('mcpOauth', { o: authorization(`${silent}/revoke`) } as never)
    let answered = false
    const change = send('PUT', '/api/mcp-servers/o', { url: 'http://127.0.0.1:9/other' }).then((r) => { answered = true; return r })
    await asked
    // The revocation is still waiting: the new address is already there without a token, and other saves go through.
    expect((await list())[0]!.url).toBe('http://127.0.0.1:9/other')
    await expect(accessToken((await list())[0]!)).rejects.toThrow('requires OAuth authorization')
    expect((await create('other')).statusCode).toBe(201)
    expect((await send('PUT', '/api/mcp-servers/o', { label: 'Again' })).statusCode).toBe(200)
    expect(answered).toBe(false)
    expect((await change).statusCode).toBe(200)
  })

  it('never sends the old token to the new address, whatever is running during the change', async () => {
    const seen: string[] = []
    const fresh = await listen((req, res) => { seen.push(req.headers.authorization ?? ''); res.writeHead(404).end() })
    const old = await listen((_req, res) => { res.writeHead(404).end() })
    await create('o', { url: `${old}/mcp`, auth: { type: 'oauth' } })
    await writeConfig('mcpOauth', { o: authorization(`${old}/revoke`) } as never)
    const discover = () => send('POST', '/api/mcp-servers/o/discover')
    await Promise.all([discover(), discover(), send('PUT', '/api/mcp-servers/o', { url: `${fresh}/mcp` }), discover(), discover()])
    await discover()
    expect(seen.join()).not.toContain('at-old')
    expect(await readConfig('mcpOauth')).toEqual({})
  })

  /** An authorization server whose token endpoint answers only once `release()` is called. */
  async function slowAuthorizationServer() {
    let release!: () => void
    let asked!: () => void
    const gate = new Promise<void>((ok) => { release = ok })
    const exchanging = new Promise<void>((ok) => { asked = ok })
    const revoked: string[] = []
    const base = await listen((req, res) => {
      const self = `http://${req.headers.host}`
      const json = (status: number, body: object) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', async () => {
        if (req.url?.startsWith('/.well-known/oauth-authorization-server')) {
          return json(200, {
            issuer: self, authorization_endpoint: `${self}/authorize`, token_endpoint: `${self}/token`, registration_endpoint: `${self}/register`,
            revocation_endpoint: `${self}/revoke`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
          })
        }
        if (req.url === '/register') return json(201, { client_id: 'dyn', redirect_uris: ['http://localhost:3000/api/mcp-servers/oauth/callback'] })
        if (req.url === '/token') {
          asked()
          await gate
          return json(200, { access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 })
        }
        if (req.url === '/revoke') { revoked.push(new URLSearchParams(body).get('token')!); return json(200, {}) }
        return res.writeHead(404).end()
      })
    })
    return { url: `${base}/mcp`, exchanging, release, revoked }
  }

  /** Server with OAuth, sign-in started and the browser back with a code, the exchange still waiting. */
  async function signingIn() {
    const as = await slowAuthorizationServer()
    await create('o', { url: as.url, auth: { type: 'oauth' } })
    const started = await send('POST', '/api/mcp-servers/o/oauth/start')
    const state = new URL(started.json().authorizationUrl).searchParams.get('state')!
    const callbackUrl = `/api/mcp-servers/oauth/callback?code=c&state=${state}`
    const callback = app.inject({ method: 'GET', url: callbackUrl }).then((r) => r.headers['location'])
    await as.exchanging
    return { as, callback, callbackUrl }
  }

  it('saves the token of a sign-in nothing interrupted, and takes its state once', async () => {
    const { as, callback, callbackUrl } = await signingIn()
    const replay = await app.inject({ method: 'GET', url: callbackUrl })
    expect(replay.headers['location']).toBe('/dashboard/mcp/servers?oauth_error=state_invalid')
    as.release()
    expect(await callback).toBe('/dashboard/mcp/servers/o?oauth=connected')
    expect(Object.keys(await readConfig('mcpOauth'))).toEqual(['o'])
  })

  it.each([
    ['the address changes', () => send('PUT', '/api/mcp-servers/o', { url: 'http://127.0.0.1:9/other' }), '/o'],
    ['the client changes', () => send('PUT', '/api/mcp-servers/o', { auth: { type: 'oauth', clientId: 'mine' } }), '/o'],
    ['OAuth is switched off', () => send('PUT', '/api/mcp-servers/o', { auth: null }), '/o'],
    ['it is disconnected', () => send('DELETE', '/api/mcp-servers/o/oauth'), '/o'],
    ['the server is deleted', () => send('DELETE', '/api/mcp-servers/o'), ''],
  ])('saves no token when %s while the code is being exchanged', async (_when, interrupt, page) => {
    const { as, callback } = await signingIn()
    expect((await interrupt()).statusCode).toBeLessThan(300)
    as.release()
    expect(await callback).toBe(`/dashboard/mcp/servers${page}?oauth_error=server_not_found`)
    expect(await readConfig('mcpOauth')).toEqual({})
    await vi.waitFor(() => expect(as.revoked).toEqual(['rt-new']))
  })

  it('refuses every write without mcpgw:manage and leaves the file untouched', async () => {
    await create('keep')
    const before = await readFile(CONFIG_PATHS.mcpServers, 'utf-8')
    const res = await Promise.all([
      send('POST', '/api/mcp-servers', { id: 'n', label: 'n', url: 'http://127.0.0.1:9/mcp' }, 'viewer'),
      send('PUT', '/api/mcp-servers/keep', { label: 'x' }, 'viewer'),
      send('DELETE', '/api/mcp-servers/keep', undefined, 'viewer'),
      send('POST', '/api/mcp-servers/keep/discover', undefined, 'viewer'),
    ])
    expect(res.map((r) => r.statusCode)).toEqual([403, 403, 403, 403])
    expect(await readFile(CONFIG_PATHS.mcpServers, 'utf-8')).toBe(before)
  })
})
