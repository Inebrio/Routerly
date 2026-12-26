import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'
import type { RouterConfig, ModelConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../usage/activity.js', () => ({ appendActivity: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../auth/auth.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../auth/auth.js')>()
  return {
    ...original,
    resolveRouterByToken: vi.fn(),
  }
})

import { readConfig } from '../config/loader.js'
import { resolveRouterByToken } from '../auth/auth.js'
import { trackUsage } from '../usage/tracker.js'
import { appendActivity } from '../usage/activity.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import {
  pickUpstreamModel,
  buildUpstreamUrl,
  buildUpstreamHeaders,
  passthroughHandler,
} from './passthrough.js'

const mockReadConfig = vi.mocked(readConfig)
const mockResolveToken = vi.mocked(resolveRouterByToken)
const mockTrackUsage = vi.mocked(trackUsage)
const mockAppendActivity = vi.mocked(appendActivity)

afterEach(() => vi.clearAllMocks())

function mockModels(models: ModelConfig[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as any
    if (key === 'instances') return instances as any
    return [] as any
  })
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const openaiModel: ModelConfig = {
  id: 'openai/gpt-4o',
  name: 'GPT-4o',
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1',
  apiKey: 'sk-openai',
  cost: { inputPerMillion: 5, outputPerMillion: 15 },
}

const anthropicModel: ModelConfig = {
  id: 'anthropic/claude-3-5-sonnet',
  name: 'Claude 3.5 Sonnet',
  provider: 'anthropic',
  endpoint: 'https://api.anthropic.com',
  apiKey: 'sk-ant',
  cost: { inputPerMillion: 3, outputPerMillion: 15 },
}

const testRouter: RouterConfig = {
  id: 'proj-1',
  name: 'Test',
  tokens: [{ id: 't1', token: 'valid-token', tokenSnippet: 'valid-tok', createdAt: '2024-01-01' }],
  members: [],
  models: [{ modelId: 'openai/gpt-4o' }],
}

// ─── pickUpstreamModel ────────────────────────────────────────────────────────

describe('pickUpstreamModel', () => {
  const allModels = [openaiModel, anthropicModel]

  it('returns first model when body has no model field', () => {
    const result = pickUpstreamModel(testRouter, allModels, null)
    expect(result?.id).toBe('openai/gpt-4o')
  })

  it('matches body.model by exact id', () => {
    const router: RouterConfig = {
      ...testRouter,
      models: [{ modelId: 'openai/gpt-4o' }, { modelId: 'anthropic/claude-3-5-sonnet' }],
    }
    const result = pickUpstreamModel(router, allModels, { model: 'anthropic/claude-3-5-sonnet' })
    expect(result?.id).toBe('anthropic/claude-3-5-sonnet')
  })

  it('matches body.model by id suffix after /', () => {
    const result = pickUpstreamModel(testRouter, allModels, { model: 'gpt-4o' })
    expect(result?.id).toBe('openai/gpt-4o')
  })

  it('matches body.model by upstreamModelId', () => {
    const modelWithUpstream: ModelConfig = {
      ...openaiModel,
      upstreamModelId: 'gpt-4o-mini',
    }
    const result = pickUpstreamModel(
      testRouter,
      [modelWithUpstream, anthropicModel],
      { model: 'gpt-4o-mini' },
    )
    expect(result?.upstreamModelId).toBe('gpt-4o-mini')
  })

  it('falls back to first model when body.model is not found', () => {
    const result = pickUpstreamModel(testRouter, allModels, { model: 'unknown-model' })
    expect(result?.id).toBe('openai/gpt-4o')
  })

  it('returns null when router has no resolvable models', () => {
    const result = pickUpstreamModel(
      { ...testRouter, models: [{ modelId: 'nonexistent' }] },
      allModels,
      null,
    )
    expect(result).toBeNull()
  })

  it('returns null when router.models is empty', () => {
    const result = pickUpstreamModel({ ...testRouter, models: [] }, allModels, null)
    expect(result).toBeNull()
  })

  it('ignores Buffer body (no model field)', () => {
    const result = pickUpstreamModel(testRouter, allModels, Buffer.from('raw bytes'))
    expect(result?.id).toBe('openai/gpt-4o')
  })
})

// ─── buildUpstreamUrl ─────────────────────────────────────────────────────────

describe('buildUpstreamUrl', () => {
  it('builds URL from OpenAI v1 endpoint + path', () => {
    expect(buildUpstreamUrl(openaiModel, '/v1/embeddings'))
      .toBe('https://api.openai.com/v1/embeddings')
  })

  it('builds URL from Anthropic endpoint (no path suffix)', () => {
    expect(buildUpstreamUrl(anthropicModel, '/v1/messages'))
      .toBe('https://api.anthropic.com/v1/messages')
  })

  it('preserves query string', () => {
    expect(buildUpstreamUrl(openaiModel, '/v1/models?limit=10'))
      .toBe('https://api.openai.com/v1/models?limit=10')
  })

  it('strips path from endpoint and uses only origin', () => {
    const modelWithPath: ModelConfig = { ...openaiModel, endpoint: 'https://api.openai.com/v1' }
    expect(buildUpstreamUrl(modelWithPath, '/v1/audio/transcriptions'))
      .toBe('https://api.openai.com/v1/audio/transcriptions')
  })
})

// ─── buildUpstreamHeaders ─────────────────────────────────────────────────────

describe('buildUpstreamHeaders', () => {
  it('injects Authorization: Bearer for OpenAI provider', () => {
    const headers = buildUpstreamHeaders(openaiModel, {
      'content-type': 'application/json',
      'authorization': 'Bearer sk-incoming',
    })
    expect(headers['authorization']).toBe('Bearer sk-openai')
    expect(headers['content-type']).toBe('application/json')
  })

  it('injects x-api-key for Anthropic provider', () => {
    const headers = buildUpstreamHeaders(anthropicModel, {
      'content-type': 'application/json',
      'x-api-key': 'old-key',
    })
    expect(headers['x-api-key']).toBe('sk-ant')
    expect(headers['authorization']).toBeUndefined()
  })

  it('preserves anthropic-version header', () => {
    const headers = buildUpstreamHeaders(anthropicModel, {
      'anthropic-version': '2023-06-01',
    })
    expect(headers['anthropic-version']).toBe('2023-06-01')
    expect(headers['x-api-key']).toBe('sk-ant')
  })

  it('drops host, content-length, connection', () => {
    const headers = buildUpstreamHeaders(openaiModel, {
      'host': 'localhost:3000',
      'content-length': '42',
      'connection': 'keep-alive',
      'content-type': 'application/json',
    })
    expect(headers['host']).toBeUndefined()
    expect(headers['content-length']).toBeUndefined()
    expect(headers['connection']).toBeUndefined()
    expect(headers['content-type']).toBe('application/json')
  })

  it('joins array header values with ", "', () => {
    const headers = buildUpstreamHeaders(openaiModel, {
      'accept': ['application/json', 'text/plain'],
    })
    expect(headers['accept']).toBe('application/json, text/plain')
  })

  it('handles missing apiKey by injecting empty Bearer', () => {
    const modelNoKey: ModelConfig = { ...openaiModel, apiKey: undefined }
    const headers = buildUpstreamHeaders(modelNoKey, {})
    expect(headers['authorization']).toBe('Bearer ')
  })

  it('injects x-api-key for anthropic-web provider', () => {
    const model: ModelConfig = { ...anthropicModel, provider: 'anthropic-web' }
    const headers = buildUpstreamHeaders(model, {})
    expect(headers['x-api-key']).toBe('sk-ant')
    expect(headers['authorization']).toBeUndefined()
  })

  it('skips headers with undefined value (line 80 true branch)', () => {
    const headers = buildUpstreamHeaders(openaiModel, {
      'x-undefined-header': undefined,
      'content-type': 'application/json',
    })
    expect(headers['x-undefined-header']).toBeUndefined()
    expect(headers['content-type']).toBe('application/json')
  })
})

// ─── passthroughHandler (integration via Fastify inject) ──────────────────────

async function buildApp(router?: RouterConfig | null, parseBinary = false) {
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as any)
  app.decorateRequest('token', null as any)
  if (parseBinary) {
    // Register binary body parser so Buffer body reaches passthroughHandler (line 162)
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
  }
  if (router !== undefined) {
    app.addHook('preHandler', async (req: any) => {
      req.router = router
    })
  }
  app.setNotFoundHandler(passthroughHandler)
  await app.ready()
  return app
}

describe('passthroughHandler', () => {
  it('sends the upstream model name when the body uses the registered id', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', mockFetch)
    mockModels([{ ...openaiModel, id: 'em/nomic-embed-text', upstreamModelId: 'nomic-embed-text' }])
    const app = await buildApp({ ...testRouter, models: [{ modelId: 'em/nomic-embed-text' }] })
    const res = await app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'em/nomic-embed-text', input: 'ciao' }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ model: 'nomic-embed-text', input: 'ciao' })
  })

  it.each([['anthropic-web', undefined], ['anthropic', 'a=b']] as const)('set-cookie and Cloudflare headers of %s upstream relayed: %s (ROUT-454)', async (provider, expected) => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 404, headers: { 'content-type': 'application/json', 'request-id': 'req_1', 'set-cookie': 'a=b; Domain=claude.ai', 'cf-ray': 'x-FCO', server: 'cloudflare' } }),
    )
    vi.stubGlobal('fetch', mockFetch)
    mockModels([{ ...anthropicModel, provider }])
    const app = await buildApp({ ...testRouter, models: [{ modelId: anthropicModel.id }] })
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings', headers: { 'content-type': 'application/json' }, payload: '{"model":"claude-3-5-sonnet","input":"x"}' })
    await app.close()
    vi.unstubAllGlobals()
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/json')
    expect(res.headers['request-id']).toBe('req_1')
    expect(res.headers['set-cookie'] === undefined ? undefined : 'a=b').toBe(expected)
    expect(res.headers['cf-ray'] === undefined ? undefined : 'x-FCO').toBe(provider === 'anthropic-web' ? undefined : 'x-FCO')
    expect(res.headers.server).toBe(provider === 'anthropic-web' ? undefined : 'cloudflare')
  })

  it('derives the upstream name from the id when upstreamModelId is not set', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', mockFetch)
    const { upstreamModelId: _omit, ...noUpstream } = openaiModel
    mockModels([{ ...noUpstream, id: 'openai/text-embedding-3-small' }])
    const app = await buildApp({ ...testRouter, models: [{ modelId: 'openai/text-embedding-3-small' }] })
    const res = await app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'openai/text-embedding-3-small', input: 'hello' }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ model: 'text-embedding-3-small', input: 'hello' })
  })

  it('proxies unhandled /v1/embeddings to upstream and returns response', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', input: 'hello' }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(mockFetch).toHaveBeenCalledOnce()
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }]
    expect(url).toBe('https://api.openai.com/v1/embeddings')
    expect(init.headers['authorization']).toBe('Bearer sk-openai')
  })

  it('returns 404 for /api/* without calling fetch', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/api/unknown' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(404)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns 404 for /health without calling fetch', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/health' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(404)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns 404 for /dashboard/* without calling fetch', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/dashboard/settings' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(404)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('returns 401 when no Authorization header and no router on request', async () => {
    const app = await buildApp(null)
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings' })
    await app.close()

    expect(res.statusCode).toBe(401)
    expect(res.json().error).toBe('unauthorized')
  })

  it('returns 401 when token is invalid', async () => {
    mockResolveToken.mockResolvedValue(null)
    const app = await buildApp(null)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: 'Bearer bad-token' },
    })
    await app.close()

    expect(res.statusCode).toBe(401)
  })

  it('returns 401 token_expired when the token it resolves itself has ended', async () => {
    mockResolveToken.mockResolvedValue({ router: {} as RouterConfig, token: { id: 't1', expiresAt: '2000-01-01T00:00:00.000Z' } as never })
    const app = await buildApp(null)
    const res = await app.inject({ method: 'POST', url: '/mcp-extra', headers: { authorization: 'Bearer ended' } })
    await app.close()

    expect([res.statusCode, res.json().error]).toEqual([401, 'token_expired'])
  })

  it('resolves router from x-api-key header (Anthropic SDK style) when request.router is null', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockResolveToken.mockResolvedValue({ router: testRouter, token: testRouter.tokens[0]! })
    mockModels([openaiModel])

    const app = await buildApp(null)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'valid-token', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', messages: [] }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(mockResolveToken).toHaveBeenCalledWith('valid-token')
  })

  it('resolves router from token when request.router is null', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockResolveToken.mockResolvedValue({ router: testRouter, token: testRouter.tokens[0]! })
    mockModels([openaiModel])

    const app = await buildApp(null)
    const res = await app.inject({
      method: 'GET',
      url: '/v1/audio/speech',
      headers: { authorization: 'Bearer valid-token' },
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  it('returns 502 no_upstream when router has no resolvable models', async () => {
    const emptyRouter: RouterConfig = { ...testRouter, models: [] }
    mockModels([openaiModel])
    const app = await buildApp(emptyRouter)
    const res = await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()

    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('no_upstream')
  })

  it('returns 502 upstream_error when fetch throws', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('upstream_error')
    expect(res.json().message).toContain('ECONNREFUSED')
  })

  it('forwards upstream non-200 status transparently', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(429)
  })

  it('sends empty reply when upstream body is null (line 202)', async () => {
    // Response with no body (null) → reply.send() without args (line 202 branch)
    const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(204)
  })

  it('returns 502 with generic message when fetch rejects with non-Error (line 178 false branch)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue('socket hang up'))

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(502)
    expect(res.json().message).toBe('upstream request failed')
  })

  it('forwards POST request with string body (line 163 branch)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({
      method: 'POST', url: '/v1/embeddings',
      headers: { 'content-type': 'text/plain' },
      payload: 'raw-string-body',
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBe('raw-string-body')
  })

  it('forwards POST request with Buffer body (line 162 branch)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('ok', { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    // parseBinary=true adds an octet-stream parser so request.body is a Buffer
    const app = await buildApp(testRouter, true)
    const res = await app.inject({
      method: 'POST', url: '/v1/files',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('binary data'),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(Buffer.isBuffer(init.body)).toBe(true)
  })

  // ── Line 49: body.model is non-string (number) → wanted = undefined → falls back to first model ──
  it('falls back to first model when body.model is a non-string value (line 49 false branch)', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    // Router has two models; body.model is a number (non-string) → wanted branch is skipped → first model used
    const router: RouterConfig = {
      ...testRouter,
      models: [{ modelId: 'openai/gpt-4o' }, { modelId: 'anthropic/claude-3-5-sonnet' }],
    }
    mockModels([openaiModel, anthropicModel])
    const app = await buildApp(router)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 42 }), // model is a number, not a string
    })
    await app.close()
    vi.unstubAllGlobals()

    // First model (openai) should be used
    expect(res.statusCode).toBe(200)
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('api.openai.com')
  })

  // ── Line 123: url.split('?')[0] ?? url — the ?? url fallback (split always returns array ──
  // The ?? url branch is TypeScript-defensive and unreachable in practice. The test below
  // covers the more important adjacent code (reserved path check with query string).
  it('returns 404 for reserved path /api/x?q=1 (split preserves reserved namespace check)', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/api/info?q=1' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(404)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('filters hop-by-hop response headers (line 183 if branch=1)', async () => {
    // upstream returns connection header → hop-by-hop → filtered out (branch=1 of !HOP_BY_HOP_RESPONSE.has(...))
    // x-custom is NOT hop-by-hop → forwarded (branch=0)
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-custom': 'keep-me',
          'connection': 'upstream-keep-alive',
        },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({
      method: 'POST', url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', input: 'hello' }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    // non-hop-by-hop headers forwarded
    expect(res.headers['x-custom']).toBe('keep-me')
    // hop-by-hop 'connection' is filtered — NOT equal to the upstream value
    expect(res.headers['connection']).not.toBe('upstream-keep-alive')
  })
})

// ─── usage tracking (T60) ─────────────────────────────────────────────────────

describe('passthroughHandler usage tracking', () => {
  it('records a proxied embeddings call with requestType embedding', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ))

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({
      method: 'POST', url: '/v1/embeddings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'gpt-4o', input: 'hello' }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockTrackUsage).toHaveBeenCalledOnce()
    expect(mockTrackUsage.mock.calls[0]?.[0]).toMatchObject({
      routerId: 'proj-1',
      requestType: 'embedding',
      outcome: 'success',
      inputTokens: 0,
      outputTokens: 0,
    })
  })

  it('records an error outcome when the upstream status is >= 400', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 429 })))

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({ method: 'POST', url: '/v1/images/generations' })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockTrackUsage.mock.calls[0]?.[0]).toMatchObject({
      requestType: 'image',
      outcome: 'error',
      errorMessage: 'upstream responded 429',
    })
  })

  it('records an error outcome when fetch throws', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({ method: 'POST', url: '/v1/audio/speech' })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockTrackUsage.mock.calls[0]?.[0]).toMatchObject({
      requestType: 'audio',
      outcome: 'error',
      errorMessage: 'ECONNREFUSED',
    })
  })

  it('ignores paths that are not model API calls', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))

    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockTrackUsage).not.toHaveBeenCalled()
  })
})

describe('passthroughHandler activity log (ROUT-563)', () => {
  it('records a non-model path as a proxy event: method + path without query, status, router, token', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', mockFetch)
    mockResolveToken.mockResolvedValue({ router: testRouter, token: testRouter.tokens[0]! })
    mockModels([openaiModel])

    const app = await buildApp(null)
    const res = await app.inject({ method: 'GET', url: '/v1/files?purpose=secret-query', headers: { authorization: 'Bearer valid-token' } })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"data":[]}') // wire untouched
    expect(mockAppendActivity).toHaveBeenCalledOnce()
    const event = mockAppendActivity.mock.calls[0]![0]
    expect(event).toMatchObject({ kind: 'proxy', outcome: 'success', name: 'GET /v1/files', status: 200, routerId: 'proj-1', tokenId: testRouter.tokens[0]!.id })
    expect(typeof event.durationMs).toBe('number')
    expect(JSON.stringify(event)).not.toContain('secret-query')
    expect(mockTrackUsage).not.toHaveBeenCalled()
  })

  it('records an upstream error status as an error event', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 404 })))
    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/v1/files/abc' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(404)
    expect(mockAppendActivity.mock.calls[0]![0]).toMatchObject({ outcome: 'error', status: 404, errorMessage: 'upstream responded 404' })
  })

  it('records a failed upstream fetch as an error event with status 502', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockAppendActivity.mock.calls[0]![0]).toMatchObject({ outcome: 'error', status: 502, name: 'GET /v1/files' })
  })

  it('does not record model calls as activity (they are usage records)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    await app.inject({ method: 'POST', url: '/v1/embeddings', headers: { 'content-type': 'application/json' }, payload: '{"input":"x"}' })
    await app.close()
    vi.unstubAllGlobals()

    expect(mockAppendActivity).not.toHaveBeenCalled()
  })

  it('a failing activity log does not break the proxied response', async () => {
    mockAppendActivity.mockRejectedValueOnce(new Error('disk full'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })))
    mockModels([openaiModel])
    const app = await buildApp(testRouter)
    const res = await app.inject({ method: 'GET', url: '/v1/files' })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('ok')
  })
})

describe('passthroughHandler privacy requirements', () => {
  const embed = { method: 'POST' as const, url: '/v1/embeddings', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ model: 'gpt-4o', input: 'hello' }) }

  function modelsWithPrivacy(privacy?: unknown) {
    const { instances, connections } = splitModelsIntoInstancesConnections([openaiModel])
    mockReadConfig.mockImplementation(async (key: string) => {
      if (key === 'connections') return connections.map((c) => ({ ...c, ...(privacy ? { privacy } : {}) })) as any
      if (key === 'instances') return instances as any
      return [] as any
    })
  }

  it('refuses with the OpenAI 503 and never calls upstream when the picked model is undeclared', async () => {
    const mockFetch = vi.fn()
    vi.stubGlobal('fetch', mockFetch)
    modelsWithPrivacy()
    const app = await buildApp({ ...testRouter, privacyRequirements: { zeroRetention: true } })
    const res = await app.inject(embed)
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(503)
    expect(res.json().error.type).toBe('server_error')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('forwards when the picked model satisfies the requirements', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', mockFetch)
    modelsWithPrivacy({ retention: { value: 'zero', source: 'verified', verifiedAt: new Date().toISOString().slice(0, 10) } })
    const app = await buildApp({ ...testRouter, privacyRequirements: { zeroRetention: true } })
    const res = await app.inject(embed)
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(mockFetch).toHaveBeenCalledOnce()
  })
})
