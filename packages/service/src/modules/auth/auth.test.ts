import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn().mockResolvedValue(undefined),
  updateConfig: vi.fn(),
}))

import authPlugin, { extractRouterToken, resolveRouterByToken } from './auth.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { resetLastTouch } from '../config/touch-last-used.js'
import type { RouterConfig } from '@routerly/shared'

const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)

vi.mocked(updateConfig).mockImplementation(updateConfigVia(readConfig as never, writeConfig as never) as never)
afterEach(() => { vi.clearAllMocks(); resetLastTouch() })

const testRouter: RouterConfig = {
  id: 'proj-1',
  name: 'Test Router',
  tokens: [
    { token: 'valid-token-123', name: 'Main', permissions: ['completion'] } as any,
    { token: 'another-token', name: 'Alt', permissions: ['completion'] } as any,
  ],
  members: [],
  models: [],
}

async function buildApp() {
  const app = Fastify({ logger: false })
  await app.register(authPlugin)
  const handler = async (req: any) => ({
    router: req.router.id,
    token: req.token.token,
    experiment: req.token.experiment,
  })
  app.get('/v1/chat/completions', handler)
  app.post('/v1/chat/completions', handler)
  await app.ready()
  return app
}

describe('extractRouterToken', () => {
  it('reads Bearer token', () => {
    expect(extractRouterToken({ authorization: 'Bearer abc' })).toBe('abc')
  })
  it('reads x-api-key', () => {
    expect(extractRouterToken({ 'x-api-key': 'key123' })).toBe('key123')
  })
  it('Bearer precedence over x-api-key', () => {
    expect(extractRouterToken({ authorization: 'Bearer a', 'x-api-key': 'b' })).toBe('a')
  })
  it('handles array-valued x-api-key', () => {
    expect(extractRouterToken({ 'x-api-key': ['k1', 'k2'] })).toBe('k1')
  })
  it('empty Bearer falls through to x-api-key', () => {
    expect(extractRouterToken({ authorization: 'Bearer    ', 'x-api-key': 'k' })).toBe('k')
  })
  it('returns null when neither present', () => {
    expect(extractRouterToken({})).toBeNull()
    expect(extractRouterToken({ authorization: 'Basic x' })).toBeNull()
    expect(extractRouterToken({ 'x-api-key': '   ' })).toBeNull()
  })
})

describe('resolveRouterByToken', () => {
  afterEach(() => { mockReadConfig.mockReset() })
  const byFile = (files: Record<string, unknown[]>) => mockReadConfig.mockImplementation((async (name: string) => files[name] ?? []) as never)

  it('with a value held by two routers (hand-edited file) keeps the first and warns once, without the value', async () => {
    const twin = { ...testRouter, id: 'proj-2', tokens: [{ id: 'tk-2', token: 'valid-token-123' } as any] }
    const first = { ...testRouter, tokens: [{ ...testRouter.tokens![0], id: 'tk-1' } as any] }
    byFile({ routers: [first, twin] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await resolveRouterByToken('valid-token-123'))?.router.id).toBe('proj-1')
    expect((await resolveRouterByToken('valid-token-123'))?.router.id).toBe('proj-1')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('router proj-1 token tk-1, router proj-2 token tk-2')
    expect(warn.mock.calls[0]![0]).not.toContain('valid-token-123')
    warn.mockRestore()
  })

  it('with a value held by a router and an experiment authenticates as the router and warns once naming every holder', async () => {
    const first = { ...testRouter, tokens: [{ ...testRouter.tokens![0], id: 'tk-1' } as any] }
    const twin = { ...testRouter, id: 'proj-2', tokens: [{ id: 'tk-2', token: 'valid-token-123' } as any] }
    byFile({ routers: [first, twin], experiments: [{ id: 'exp-1', tokens: [{ id: 'tk-3', token: 'valid-token-123' }] }] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await resolveRouterByToken('valid-token-123'))?.router.id).toBe('proj-1')
    expect((await resolveRouterByToken('valid-token-123'))?.router.id).toBe('proj-1')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('matches 3 stored tokens (router proj-1 token tk-1, router proj-2 token tk-2, experiment exp-1 token tk-3)')
    expect(warn.mock.calls[0]![0]).not.toContain('valid-token-123')
    warn.mockRestore()
  })

  it('with a value held by one router and one experiment warns, and a router-only value does not', async () => {
    byFile({ routers: [testRouter], experiments: [{ id: 'exp-9', tokens: [{ id: 'tk-9', token: 'valid-token-123' }] }] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await resolveRouterByToken('valid-token-123')
    expect(warn.mock.calls[0]![0]).toContain('matches 2 stored tokens')
    warn.mockClear()
    await resolveRouterByToken('another-token')
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('authPlugin', () => {
  it('allows requests to /health without auth', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/health' })
    // Route not registered but no 401 — auth didn't block it
    expect(res.statusCode).not.toBe(401)
    await app.close()
  })

  it('allows requests to / without auth', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).not.toBe(401)
    await app.close()
  })

  it('allows requests to /dashboard/* without auth', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/dashboard/something' })
    expect(res.statusCode).not.toBe(401)
    await app.close()
  })

  it('allows requests to /api/* without auth', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/api/models' })
    expect(res.statusCode).not.toBe(401)
    await app.close()
  })

  // ROUT-1285: the OAuth probe endpoints registered by mcpHttpRoutes answer
  // 404 themselves; the proxy auth must not turn them into 401 first.
  it.each([
    ['GET', '/.well-known/oauth-protected-resource'],
    ['GET', '/.well-known/oauth-authorization-server'],
    ['GET', '/.well-known/openid-configuration'],
    ['GET', '/authorize'],
    ['POST', '/token'],
    ['POST', '/register'],
  ])('lets %s %s through without auth (not 401)', async (method, url) => {
    const app = await buildApp()
    const res = await app.inject({ method: method as 'GET' | 'POST', url })
    // Unregistered here, so Fastify's own 404 — the point is it is not 401.
    expect(res.statusCode).toBe(404)
    await app.close()
  })

  it('returns 401 when Authorization header is missing', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/chat/completions' })
    expect(res.statusCode).toBe(401)
    expect(res.json().error).toMatchObject({ type: 'invalid_request_error', code: 'invalid_api_key' })
    await app.close()
  })

  it('returns Anthropic-shaped 401 on /v1/messages', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/v1/messages', payload: {} })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } })
    await app.close()
  })

  it('returns Anthropic-shaped 401 on /v1/models only with the anthropic-version header (ROUT-693)', async () => {
    const app = await buildApp()
    const anthropic = await app.inject({ method: 'GET', url: '/v1/models', headers: { 'anthropic-version': '2023-06-01' } })
    expect(anthropic.statusCode).toBe(401)
    expect(anthropic.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } })
    const openai = await app.inject({ method: 'GET', url: '/v1/models' })
    expect(openai.json().error).toMatchObject({ type: 'invalid_request_error', code: 'invalid_api_key' })
    await app.close()
  })

  it('returns 401 when Authorization header does not start with Bearer', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Basic abc123' },
    })
    expect(res.statusCode).toBe(401)
    await app.close()
  })

  it('returns 401 when token is invalid', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer invalid-token' },
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toContain('Invalid router token')
    await app.close()
  })

  it('allows request with valid token and decorates request with router and token', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().router).toBe('proj-1')
    expect(res.json().token).toBe('valid-token-123')
    await app.close()
  })

  it('authenticates via x-api-key header (Anthropic SDK style)', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { 'x-api-key': 'valid-token-123' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().router).toBe('proj-1')
    expect(res.json().token).toBe('valid-token-123')
    await app.close()
  })

  it('returns 401 for invalid x-api-key', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { 'x-api-key': 'nope' },
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toContain('Invalid router token')
    await app.close()
  })

  it('Bearer takes precedence over x-api-key when both present', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123', 'x-api-key': 'another-token' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().token).toBe('valid-token-123')
    await app.close()
  })

  it('falls back to x-api-key when Authorization is not Bearer', async () => {
    mockReadConfig.mockResolvedValue([testRouter])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Basic abc', 'x-api-key': 'valid-token-123' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().token).toBe('valid-token-123')
    await app.close()
  })

  it('matches token from second router in list', async () => {
    const router2: RouterConfig = {
      id: 'proj-2', name: 'P2',
      tokens: [{ token: 'p2-token', name: 'T', permissions: [] } as any],
      members: [], models: [],
    }
    mockReadConfig.mockResolvedValue([testRouter, router2])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer p2-token' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().router).toBe('proj-2')
    await app.close()
  })

  it('handles router with no tokens array', async () => {
    const routerNoTokens: RouterConfig = {
      id: 'proj-empty', name: 'Empty',
      tokens: [],
      members: [], models: [],
    }
    mockReadConfig.mockResolvedValue([routerNoTokens])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer anything' },
    })
    expect(res.statusCode).toBe(401)
    await app.close()
  })

  it('handles router with undefined tokens (line 35 || [] branch)', async () => {
    const routerUndefinedTokens: any = {
      id: 'proj-undef', name: 'Undef',
      tokens: undefined,
      members: [], models: [],
    }
    mockReadConfig.mockResolvedValue([routerUndefinedTokens])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer anything' },
    })
    expect(res.statusCode).toBe(401)
    await app.close()
  })

  it('returns 401 when token is expired', async () => {
    const expired = new Date(Date.now() - 1000).toISOString()
    const routerWithExpired: RouterConfig = {
      id: 'proj-exp', name: 'Exp',
      tokens: [{ token: 'expired-token', name: 'T', permissions: ['completion'], expiresAt: expired } as any],
      members: [], models: [],
    }
    mockReadConfig.mockResolvedValue([routerWithExpired])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer expired-token' },
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toBe('Token expired')
    await app.close()
  })

  it('allows valid token with future expiresAt', async () => {
    const future = new Date(Date.now() + 86400000).toISOString()
    const routerWithFuture: RouterConfig = {
      id: 'proj-fut', name: 'Fut',
      tokens: [{ token: 'future-token', name: 'T', permissions: ['completion'], expiresAt: future } as any],
      members: [], models: [],
    }
    mockReadConfig.mockResolvedValue([routerWithFuture])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer future-token' },
    })
    expect(res.statusCode).toBe(200)
    await app.close()
  })

  it('updates lastUsedAt and calls writeConfig on valid auth', async () => {
    const routers = [testRouter]
    // readConfig called twice: once in resolveRouterByToken, once in preHandler for lastUsedAt update
    mockReadConfig.mockResolvedValue(JSON.parse(JSON.stringify(routers)))
    const app = await buildApp()
    await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    // writeConfig should have been called to persist lastUsedAt
    expect(mockWriteConfig).toHaveBeenCalledWith('routers', expect.any(Array))
    await app.close()
  })

  it('skips writeConfig when router is not found in routers list (pi === -1)', async () => {
    // First call (resolveRouterByToken) returns the router, second call (lastUsedAt) returns empty list
    mockReadConfig
      .mockResolvedValueOnce([testRouter]) // resolveRouterByToken
      .mockResolvedValueOnce([])             // experiments, checked for a shared value
      .mockResolvedValueOnce([])             // lastUsedAt update — router not in list
    const app = await buildApp()
    await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    // writeConfig should NOT be called when pi === -1
    expect(mockWriteConfig).not.toHaveBeenCalled()
    await app.close()
  })

  it('line 89 .catch: swallows writeConfig rejection on lastUsedAt update', async () => {
    mockReadConfig.mockResolvedValue(JSON.parse(JSON.stringify([testRouter])))
    mockWriteConfig.mockRejectedValueOnce(new Error('disk full'))
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    // Request still succeeds (write failure is non-fatal)
    expect(res.statusCode).toBe(200)
    await app.close()
  })

  it('line 87 ?? -1: tokens undefined in second readConfig call (ti = -1)', async () => {
    // First call: router has valid token → auth passes
    // Second call (lastUsedAt update): router exists but tokens is undefined → ?? -1 branch
    const routerWithUndefinedTokens: any = { id: 'proj-1', name: 'Test', tokens: undefined, members: [], models: [] }
    mockReadConfig
      .mockResolvedValueOnce([testRouter])                 // resolveRouterByToken
      .mockResolvedValueOnce([])                           // experiments, checked for a shared value
      .mockResolvedValueOnce([routerWithUndefinedTokens])  // lastUsedAt: pi !== -1 but tokens undefined
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    // Request succeeds — tokens undefined is handled gracefully
    expect(res.statusCode).toBe(200)
    await app.close()
  })

  it('line 88 ti !== -1: tokens found → updates lastUsedAt (the true branch)', async () => {
    // Both calls return router with tokens → ti !== -1 → updates lastUsedAt
    mockReadConfig.mockResolvedValue(JSON.parse(JSON.stringify([testRouter])))
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    expect(res.statusCode).toBe(200)
    // writeConfig called with updated lastUsedAt
    expect(mockWriteConfig).toHaveBeenCalled()
    await app.close()
  })
})

describe('authPlugin — experiment tokens (T71)', () => {
  const experiment: any = {
    id: 'exp-1',
    name: 'Prompt A vs B',
    rotation: 'round-robin',
    variants: [{ id: 'v-a', routerId: 'proj-1' }, { id: 'v-b', routerId: 'proj-2' }],
    tokens: [{ token: 'sk-rt-exp', name: 'Main', permissions: ['completion'] }],
    createdAt: '2026-08-01T00:00:00.000Z',
  }
  const router2: RouterConfig = { id: 'proj-2', name: 'P2', tokens: [], members: [], models: [] }

  function stub(experiments: any[], routers: RouterConfig[] = [testRouter, router2]) {
    mockReadConfig.mockImplementation(((key: string) =>
      Promise.resolve(key === 'experiments' ? JSON.parse(JSON.stringify(experiments)) : JSON.parse(JSON.stringify(routers)))) as any)
  }

  it('routes an experiment token to a variant router and reports the pick', async () => {
    stub([experiment])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-rt-exp' },
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().router).toBe('proj-1')
    expect(res.json().experiment).toEqual({ id: 'exp-1', variantId: 'v-a', pick: 'round_robin' })
    await app.close()
  })

  it('leaves request.experiment unset for a plain router token', async () => {
    stub([experiment])
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer valid-token-123' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().experiment).toBeUndefined()
    await app.close()
  })

  it('refuses an expired experiment token with 401', async () => {
    stub([{ ...experiment, tokens: [{ token: 'sk-rt-exp', name: 'Main', expiresAt: '2020-01-01T00:00:00.000Z' }] }])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-rt-exp' },
      payload: {},
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toBe('Token expired')
    await app.close()
  })

  it('answers 503 when every variant router is gone', async () => {
    stub([experiment], [])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-rt-exp' },
      payload: {},
    })
    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('experiment_misconfigured')
    await app.close()
  })

  it('still answers 401 for a token that is neither a router nor an experiment', async () => {
    stub([experiment])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-rt-nothing' },
      payload: {},
    })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.message).toContain('Invalid router token')
    await app.close()
  })
})
