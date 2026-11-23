import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), effectivePort: () => 3000 }))
import { readConfig } from '../config/loader.js'
import { playgroundProxyRoutes } from './playground-proxy.js'

const mockRead = vi.mocked(readConfig as (k: string) => Promise<any>)
const SECRET = 'rly_secret_token_value'
const future = new Date(Date.now() + 86400000).toISOString()
const past = new Date(Date.now() - 86400000).toISOString()

async function app(perms: string[], routers: any[]) {
  mockRead.mockImplementation(async (k: string) => (k === 'routers' ? routers : { port: 3000 }))
  const a = Fastify({ logger: false })
  a.addHook('onRequest', async (req) => { (req as any).dashUser = { permissions: perms } })
  await a.register(playgroundProxyRoutes)
  return a
}
const url = '/api/routers/r1/playground/chat/completions'
const all = ['router:read', 'token:read']
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('playground proxy', () => {
  it('forwards with the router token (skipping expired) and never returns it', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const a = await app(all, [{ id: 'r1', tokens: [{ id: 'a', token: 'old', expiresAt: past }, { id: 'b', token: SECRET, expiresAt: future }] }])
    const r = await a.inject({ method: 'POST', url, headers: { 'x-routerly-trace': 'c1' }, payload: { model: 'm', messages: [] } })
    expect(r.statusCode).toBe(200)
    expect(r.body).toBe('{"ok":1}')
    expect(r.body).not.toContain(SECRET)
    const [u, init] = fetchMock.mock.calls[0] as unknown as [string, any]
    expect(u).toBe('http://127.0.0.1:3000/v1/chat/completions')
    expect(init.headers.Authorization).toBe(`Bearer ${SECRET}`)
    expect(init.headers['x-routerly-trace']).toBe('c1')
  })
  it('streams SSE through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"a":1}\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })))
    const a = await app(all, [{ id: 'r1', tokens: [{ id: 'b', token: SECRET }] }])
    const r = await a.inject({ method: 'POST', url, payload: {} })
    expect(r.headers['content-type']).toContain('text/event-stream')
    expect(r.body).toContain('[DONE]')
  })
  it('403 without token:read', async () => {
    const a = await app(['router:read'], [{ id: 'r1', tokens: [{ id: 'b', token: SECRET }] }])
    expect((await a.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(403)
  })
  it('404 unknown router', async () => {
    const a = await app(all, [])
    const r = await a.inject({ method: 'POST', url, payload: {} })
    expect(r.statusCode).toBe(404); expect(r.json().error).toBe('router_not_found')
  })
  it('422 router_has_no_token when none valid', async () => {
    const a = await app(all, [{ id: 'r1', tokens: [{ id: 'a', token: 'x', expiresAt: past }] }])
    const r = await a.inject({ method: 'POST', url, payload: {} })
    expect(r.statusCode).toBe(422); expect(r.json().error).toBe('router_has_no_token')
  })
  it('passes upstream error status through, 502 when gateway is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"message":"bad"}}', { status: 401, headers: { 'content-type': 'application/json' } })))
    const a = await app(all, [{ id: 'r1', tokens: [{ id: 'b', token: SECRET }] }])
    expect((await a.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    const r = await a.inject({ method: 'POST', url, payload: {} })
    expect(r.statusCode).toBe(502); expect(r.body).not.toContain(SECRET)
  })
})
