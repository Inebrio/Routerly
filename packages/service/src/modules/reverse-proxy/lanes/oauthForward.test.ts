import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'
import type { RouterConfig, ModelConfig, AppliedCallConfig, TraceEntry } from '@routerly/shared'
import { buildRecap } from '../../trace/recap.js'
import { buildOAuthForwardHeaders, forwardAnthropicOAuth, forwardAnthropicApiKey, upstreamModelName } from './oauthForward.js'

vi.mock('../../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
import { trackUsage } from '../../usage/tracker.js'
const mockTrackUsage = vi.mocked(trackUsage)
vi.mock('../execute.js', () => ({ handleProviderResult: vi.fn() }))
import { handleProviderResult } from '../execute.js'
const mockHealth = vi.mocked(handleProviderResult)

afterEach(() => vi.clearAllMocks())

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const oauthModel: ModelConfig = {
  id: 'claude-max',
  name: 'Claude Max (subscription)',
  provider: 'anthropic-oauth',
  endpoint: 'https://api.anthropic.com',
  apiKey: 'sk-ant-oat-stored-token',
  cost: { inputPerMillion: 0, outputPerMillion: 0 },
}

const testRouter: RouterConfig = {
  id: 'proj-1',
  name: 'Test',
  tokens: [{ id: 't1', token: 'valid-token', createdAt: '2024-01-01' }],
  members: [],
  models: [{ modelId: 'claude-max' }],
}

const attribution = { routerId: 'proj-1', token: undefined }

// ─── subscription-unsupported betas ───────────────────────────────────────────

describe('buildOAuthForwardHeaders / betas', () => {
  it('drops the 1M-context beta a subscription credential cannot use, keeping the rest', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {
      'anthropic-beta': 'claude-code-20250219,context-1m-2025-08-07,interleaved-thinking-2025-05-14',
    })
    const betas = h['anthropic-beta']!.split(',')
    expect(betas).toContain('claude-code-20250219')
    expect(betas).toContain('interleaved-thinking-2025-05-14')
    expect(betas).toContain('oauth-2025-04-20')
    expect(betas.some((b) => b.startsWith('context-1m-'))).toBe(false)
  })
})

// ─── upstreamModelName ────────────────────────────────────────────────────────

describe('upstreamModelName', () => {
  const m = (id: string, upstreamModelId?: string): ModelConfig =>
    ({ ...oauthModel, id, ...(upstreamModelId ? { upstreamModelId } : {}) })

  it('strips the provider namespace from a namespaced upstreamModelId', () => {
    expect(upstreamModelName(m('anthropic/claude-haiku-4-5', 'anthropic/claude-haiku-4-5'))).toBe('claude-haiku-4-5')
  })

  it('keeps an upstreamModelId that is already bare', () => {
    expect(upstreamModelName(m('anthropic/claude-haiku-4-5', 'claude-haiku-4-5-20251001'))).toBe('claude-haiku-4-5-20251001')
  })

  it('keeps a slash that belongs to the model name itself', () => {
    expect(upstreamModelName(m('ollama/fauxpaslife/arch-router:1.5b', 'ollama/fauxpaslife/arch-router:1.5b')))
      .toBe('fauxpaslife/arch-router:1.5b')
  })

  it('falls back to the id when upstreamModelId is absent', () => {
    expect(upstreamModelName(m('anthropic/claude-haiku-4-5'))).toBe('claude-haiku-4-5')
  })

  it('never returns an empty name', () => {
    expect(upstreamModelName(m('anthropic/', 'anthropic/'))).toBe('anthropic/')
  })
})

// ─── buildOAuthForwardHeaders ─────────────────────────────────────────────────

describe('buildOAuthForwardHeaders', () => {
  it('injects the stored OAuth token as Authorization and never sets x-api-key', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {
      authorization: 'Bearer rly-tenant-token',
      'x-api-key': 'leftover',
      'content-type': 'application/json',
    })
    expect(h['authorization']).toBe('Bearer sk-ant-oat-stored-token')
    expect(h['x-api-key']).toBeUndefined()
    expect(h['content-type']).toBe('application/json')
  })

  it('adds the dangerous-direct-browser-access header', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {})
    expect(h['anthropic-dangerous-direct-browser-access']).toBe('true')
  })

  it('adds the oauth beta when the client sent none', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {})
    expect(h['anthropic-beta']).toBe('oauth-2025-04-20')
  })

  it("merges the oauth beta with the client's betas without clobbering", () => {
    const h = buildOAuthForwardHeaders(oauthModel, {
      'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
    })
    expect(h['anthropic-beta']).toBe(
      'fine-grained-tool-streaming-2025-05-14,oauth-2025-04-20',
    )
  })

  it('does not duplicate the oauth beta when already present', () => {
    const h = buildOAuthForwardHeaders(oauthModel, { 'anthropic-beta': 'oauth-2025-04-20' })
    expect(h['anthropic-beta']).toBe('oauth-2025-04-20')
  })

  it('ignores empty segments in the client betas', () => {
    const h = buildOAuthForwardHeaders(oauthModel, { 'anthropic-beta': 'a,,b' })
    expect(h['anthropic-beta']).toBe('a,b,oauth-2025-04-20')
  })

  it('defaults anthropic-version when absent', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {})
    expect(h['anthropic-version']).toBe('2023-06-01')
  })

  it("preserves the client's anthropic-version when present", () => {
    const h = buildOAuthForwardHeaders(oauthModel, { 'anthropic-version': '2099-01-01' })
    expect(h['anthropic-version']).toBe('2099-01-01')
  })

  it('drops hop-by-hop and inbound auth headers', () => {
    const h = buildOAuthForwardHeaders(oauthModel, {
      host: 'localhost:3000',
      'content-length': '42',
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      'content-type': 'application/json',
    })
    expect(h['host']).toBeUndefined()
    expect(h['content-length']).toBeUndefined()
    expect(h['connection']).toBeUndefined()
    expect(h['transfer-encoding']).toBeUndefined()
    expect(h['content-type']).toBe('application/json')
  })

  it('joins array-valued headers with ", "', () => {
    const h = buildOAuthForwardHeaders(oauthModel, { 'x-multi': ['a', 'b'] })
    expect(h['x-multi']).toBe('a, b')
  })

  it('skips headers with an undefined value', () => {
    const h = buildOAuthForwardHeaders(oauthModel, { 'x-skip': undefined })
    expect(h['x-skip']).toBeUndefined()
  })

  it('injects an empty Bearer when the model has no apiKey', () => {
    const h = buildOAuthForwardHeaders({ ...oauthModel, apiKey: undefined }, {})
    expect(h['authorization']).toBe('Bearer ')
  })
})

// ─── forwardAnthropicOAuth (integration via Fastify inject) ───────────────────

/** A failed upstream answer is returned to the lane, not sent (ROUT-1002): the harness keeps it in `sink`. */
async function buildApp(model: ModelConfig, setRouter = true, sink: { returned?: { status: number; message: string; body: unknown } } = {}) {
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as any)
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) =>
    done(null, body as string),
  )
  app.addHook('preHandler', async (req: any) => {
    if (setRouter) req.router = testRouter
  })
  app.route({
    method: ['GET', 'POST'],
    url: '/v1/messages',
    handler: async (req, reply) => {
      const r = await forwardAnthropicOAuth(req, reply, model, { attribution })
      const f = r as { status?: unknown; message?: unknown } | undefined
      if (typeof f?.status === 'number' && typeof f.message === 'string') {
        sink.returned = r as { status: number; message: string; body: unknown }
        return reply.code(299).send('unanswered')
      }
      return r
    },
  })
  await app.ready()
  return app
}

describe('forwardAnthropicOAuth', () => {
  it('forwards verbatim to the upstream with the OAuth credential', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ type: 'message', id: 'msg_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const payload = {
      model: 'claude-sonnet-4-5',
      max_tokens: 100,
      system: 'You are Claude Code, built by Anthropic.',
      messages: [{ role: 'user', content: 'hi' }],
    }
    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer rly-tenant-token',
        'anthropic-version': '2023-06-01',
      },
      payload: JSON.stringify(payload),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(res.json().type).toBe('message')
    expect(mockFetch).toHaveBeenCalledOnce()

    const [url, init] = mockFetch.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ]
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(init.headers['authorization']).toBe('Bearer sk-ant-oat-stored-token')
    expect(init.headers['x-api-key']).toBeUndefined()
    expect(init.headers['anthropic-beta']).toContain('oauth-2025-04-20')
    // Body forwarded verbatim except the `model` field, which is rewritten to
    // the upstream model id (commit a076266) — system block etc. preserved.
    expect(init.body).toBe(JSON.stringify({ ...payload, model: 'claude-max' }))
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'success' }))
  })

  it('pipes a streamed SSE response back and preserves content-type', async () => {
    const sse = new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'),
        )
        c.close()
      },
    })
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('text/event-stream')
    expect(res.body).toContain('message_start')
  })

  it('returns an upstream non-2xx answer to the lane, unsent', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const sink: { returned?: { status: number; message: string; body: unknown } } = {}
    const app = await buildApp(oauthModel, true, sink)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(299)
    expect(sink.returned).toMatchObject({ status: 401, body: { error: { type: 'authentication_error' } } })
  })

  it('returns a network failure to the lane as a 502 UpstreamFailure with an Anthropic-shaped body', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    vi.stubGlobal('fetch', mockFetch)

    const sink: { returned?: { status: number; message: string; body: unknown } } = {}
    const app = await buildApp(oauthModel, true, sink)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(299)
    expect(sink.returned).toMatchObject({ status: 502, body: { type: 'error', error: { message: expect.stringContaining('ECONNREFUSED') } } })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'error' }))
  })

  it('falls back to a generic message when fetch rejects with a non-Error', async () => {
    const mockFetch = vi.fn().mockRejectedValue('socket hang up')
    vi.stubGlobal('fetch', mockFetch)

    const sink: { returned?: { status: number; message: string; body: unknown } } = {}
    const app = await buildApp(oauthModel, true, sink)
    await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(sink.returned).toMatchObject({ status: 502, body: { error: { message: 'upstream request failed' } } })
  })

  it('handles an empty (204) upstream response body', async () => {
    const mockFetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(204)
  })

  it('forwards normal headers but strips hop-by-hop response headers', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-anthropic-foo': 'bar',
          'content-encoding': 'identity',
        },
      }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.headers['x-anthropic-foo']).toBe('bar')
    expect(res.headers['content-encoding']).toBeUndefined()
  })

  it('forwards a GET request without a body', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'GET',
      url: '/v1/messages',
      headers: { authorization: 'Bearer rly-tenant-token' },
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBeUndefined()
  })

  it('forwards a string body verbatim', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'text/plain' },
      payload: 'raw-passthrough-string',
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBe('raw-passthrough-string')
  })

  it('line 108: .catch(() => {}) swallows trackUsage rejection on fetch-throws path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED catch-swallow')))

    const sink: { returned?: { status: number; message: string; body: unknown } } = {}
    const app = await buildApp(oauthModel, true, sink) // setRouter = true so routerId is present
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    // The .catch() swallows the rejection; the failure is still returned to the lane
    expect(res.statusCode).toBe(299)
    expect(sink.returned).toMatchObject({ status: 502 })
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })

  it('line 137: .catch(() => {}) swallows trackUsage rejection on success path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ))

    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], max_tokens: 1 }),
    })
    await app.close()
    vi.unstubAllGlobals()

    expect(res.statusCode).toBe(200)
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })
})

// ─── usage capture on the verbatim forward (ROUT-199) ─────────────────────────

describe('forwardAnthropicOAuth usage capture', () => {
  const post = async (upstreamBody: string, contentType: string) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(upstreamBody, { status: 200, headers: { 'content-type': contentType } }),
    ))
    const app = await buildApp(oauthModel)
    const res = await app.inject({
      method: 'POST', url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ model: 'x', max_tokens: 1, messages: [] }),
    })
    await app.close()
    vi.unstubAllGlobals()
    return res
  }

  it('records usage of a non-stream response and returns the body byte-identical', async () => {
    const raw = JSON.stringify({ type: 'message', usage: { input_tokens: 9, output_tokens: 16 } })
    const res = await post(raw, 'application/json')
    expect(res.body).toBe(raw)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 9, outputTokens: 16, outcome: 'success' }))
  })

  it('records usage of an SSE stream (message_start + message_delta, cache folded into input) byte-identical', async () => {
    const raw =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":3,"cache_creation_input_tokens":1,"output_tokens":1}}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":16}}\n\n'
    const res = await post(raw, 'text/event-stream')
    expect(res.body).toBe(raw)
    expect(mockTrackUsage).toHaveBeenCalledOnce()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 9, outputTokens: 16, cachedInputTokens: 3, cacheCreationInputTokens: 1,
    }))
  })

  it('records the first output event and the output events of an SSE stream, none for a JSON body (ROUT-1297)', async () => {
    const raw =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"Read"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":16}}\n\n'
    await post(raw, 'text/event-stream')
    const streamed = mockTrackUsage.mock.calls.at(-1)![0]
    expect(streamed.ttftMs).toEqual(expect.any(Number))
    expect(streamed.outputChunks).toBe(2)
    mockTrackUsage.mockClear()
    await post(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 9, output_tokens: 16 } }), 'application/json')
    expect(mockTrackUsage.mock.calls.at(-1)![0]).not.toHaveProperty('ttftMs')
  })

  it('does not fail the request on a non-JSON body', async () => {
    const res = await post('not json', 'application/json')
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('not json')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 0, outputTokens: 0 }))
  })
})

describe('forwardAnthropicApiKey anthropic-web', () => {
  const webModel: ModelConfig = {
    id: 'anthropic-web/claude-sonnet-4-5',
    name: 'web',
    provider: 'anthropic-web',
    endpoint: 'https://claude.ai',
    apiKey: 'sk-ant-sid-bad',
    cost: { inputPerMillion: 0, outputPerMillion: 0 },
  }

  async function call(upstream: Response) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream))
    const app = Fastify({ logger: false })
    app.route({ method: 'POST', url: '/v1/messages', handler: (req, reply) => forwardAnthropicApiKey(req, reply, webModel, { attribution }) })
    await app.ready()
    const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","messages":[]}' })
    await app.close()
    vi.unstubAllGlobals()
    return res
  }

  it('turns an empty upstream 404 into an Anthropic error and drops claude.ai headers/cookies', async () => {
    const res = await call(new Response(null, {
      status: 404,
      headers: { 'set-cookie': '__cf_bm=x; Domain=claude.ai', server: 'cloudflare', 'cf-ray': 'abc' },
    }))
    expect(res.statusCode).toBe(404)
    expect(res.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } })
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(res.headers['cf-ray']).toBeUndefined()
    expect(res.headers['server']).toBeUndefined()
  })

  it('keeps a JSON upstream body and drops set-cookie on success', async () => {
    const res = await call(new Response('{"type":"message"}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'set-cookie': 'a=b' },
    }))
    expect(res.json().type).toBe('message')
    expect(res.headers['set-cookie']).toBeUndefined()
  })
})

// ─── non-2xx: recorded with a reason and returned to the lane, which decides the client's answer (ROUT-1002) ──

describe('forwardAnthropicApiKey upstream failure', () => {
  const keyModel: ModelConfig = { ...oauthModel, id: 'anthropic/claude-haiku-4-5', provider: 'anthropic' }
  const upstream400 = () => new Response(
    JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 128000 > 64000' } }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  )

  async function run(upstream: () => Response) {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => upstream()))
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    let returned: unknown
    app.post('/v1/messages', async (req, reply) => {
      returned = await forwardAnthropicApiKey(req, reply, keyModel, { attribution })
      return reply.code(299).send('not answered by the forwarder')
    })
    await app.ready()
    const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","max_tokens":128000}' })
    await app.close()
    vi.unstubAllGlobals()
    return { res, returned }
  }

  it('returns the failure to the lane without answering the client, and records its message', async () => {
    const { res, returned } = await run(upstream400)
    expect(res.statusCode).toBe(299)
    expect(returned).toMatchObject({ status: 400, message: 'Upstream returned 400: max_tokens: 128000 > 64000' })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'error', errorMessage: 'Upstream returned 400: max_tokens: 128000 > 64000',
    }))
  })

  it('keeps the Retry-After of an upstream 429 in the failure, for the exhaustion decision', async () => {
    const { returned } = await run(() => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' },
    }))
    expect(returned).toMatchObject({ status: 429, headers: { 'retry-after': '7' } })
  })
})

describe('onAccepted: the lane hears of a 2xx before the client gets the answer (ROUT-1069)', () => {
  const keyModel: ModelConfig = { ...oauthModel, id: 'anthropic/claude-haiku-4-5', provider: 'anthropic' }

  async function run(forward: typeof forwardAnthropicOAuth, model: ModelConfig, status: number) {
    const order: string[] = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(
      new ReadableStream({ pull(c) { order.push('body'); c.enqueue(new TextEncoder().encode('{"type":"message"}')); c.close() } }, { highWaterMark: 0 }),
      { status, headers: { 'content-type': 'application/json' } },
    )))
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.post('/v1/messages', async (req, reply) => {
      const sent = await forward(req, reply, model, { attribution, onAccepted: () => order.push('accepted') })
      if (!reply.sent) return reply.code(299).send('not answered by the forwarder')
      return sent
    })
    await app.ready()
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","messages":[]}' })
    await app.close()
    vi.unstubAllGlobals()
    return order
  }

  for (const [name, forward, model] of [['OAuth', forwardAnthropicOAuth, oauthModel], ['API key', forwardAnthropicApiKey, keyModel]] as const) {
    it(`${name}: called once, before the body is relayed`, async () => {
      expect(await run(forward, model, 200)).toEqual(['accepted', 'body'])
    })

    it(`${name}: not called on a failure`, async () => {
      expect(await run(forward, model, 500)).not.toContain('accepted')
    })
  }
})

describe('pass-through usage records of requests with tools (ROUT-1128)', () => {
  const tools = '[{"name":"f","input_schema":{"type":"object"}}]'

  async function record(forward: typeof forwardAnthropicOAuth, status: number, payload: string) {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'tools are not supported' } }),
      { status, headers: { 'content-type': 'application/json' } },
    )))
    const app = Fastify({ logger: false })
    app.post('/v1/messages', async (req, reply) => forward(req, reply, oauthModel, { attribution }))
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload })
    await app.close()
    vi.unstubAllGlobals()
    return mockTrackUsage.mock.calls[0]![0]
  }

  for (const [name, forward] of [['OAuth', forwardAnthropicOAuth], ['API key', forwardAnthropicApiKey]] as const) {
    it(`${name}: marks the 400 on a request with tools, with its attribution`, async () => {
      expect(await record(forward, 400, `{"model":"x","tools":${tools}}`)).toMatchObject({ routerId: 'proj-1', withTools: true, requestRejected: true })
    })

    it(`${name}: keeps a 500 as a model fault and adds nothing without tools`, async () => {
      const failed = await record(forward, 500, `{"model":"x","tools":${tools}}`)
      expect(failed).toMatchObject({ withTools: true })
      expect(failed).not.toHaveProperty('requestRejected')
      mockTrackUsage.mockClear()
      expect(await record(forward, 400, '{"model":"x"}')).not.toHaveProperty('withTools')
    })
  }
})

describe('forwardAnthropicOAuth call settings (ROUT-306)', () => {
  const payload = { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }

  const send = async (body: unknown, callSettings?: AppliedCallConfig) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"type":"message"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_r, b, done) => done(null, b as string))
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.route({
      method: 'POST', url: '/v1/messages',
      handler: (req, reply) => forwardAnthropicOAuth(req, reply, oauthModel, { attribution, callSettings }),
    })
    await app.ready()
    await app.inject({
      method: 'POST', url: '/v1/messages',
      headers: { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    })
    await app.close()
    vi.unstubAllGlobals()
    return (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string
  }

  it('without settings the body is exactly today\'s (model rewrite only)', async () => {
    expect(await send(payload)).toBe(JSON.stringify({ ...payload, model: 'claude-max' }))
  })

  it('empty applied settings leave the body byte-identical', async () => {
    expect(await send(payload, { tier: 'low', source: 'router', applied: {} })).toBe(JSON.stringify({ ...payload, model: 'claude-max' }))
  })

  it('applied effort and max tokens are written in the documented fields, nothing else changes', async () => {
    const out = JSON.parse(await send(payload, { tier: 'high', source: 'router', applied: { effort: 'high', maxOutputTokens: 4000 } }))
    expect(out).toEqual({ ...payload, model: 'claude-max', max_tokens: 4000, output_config: { effort: 'high' } })
  })

  it('effort merges into an existing output_config instead of replacing it', async () => {
    const withCfg = { ...payload, output_config: { format: { type: 'json_schema' } } }
    const out = JSON.parse(await send(withCfg, { tier: 'high', source: 'router', applied: { effort: 'low' } }))
    expect(out.output_config).toEqual({ format: { type: 'json_schema' }, effort: 'low' })
  })

  it('a non-JSON body is forwarded verbatim even with settings', async () => {
    expect(await send('not json', { tier: 'high', source: 'router', applied: { effort: 'high' } })).toBe('not json')
  })

  it('usage record carries callConfig', async () => {
    const cc: AppliedCallConfig = { tier: 'low', source: 'profile', applied: { maxOutputTokens: 50 } }
    await send(payload, cc)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ callConfig: cc }))
  })
})

describe('network failure of a verbatim forward', () => {
  const cases: Array<[string, typeof forwardAnthropicOAuth, ModelConfig]> = [
    ['forwardAnthropicOAuth', forwardAnthropicOAuth, oauthModel],
    ['forwardAnthropicApiKey', forwardAnthropicApiKey, { ...oauthModel, provider: 'anthropic' }],
  ]
  for (const [name, fn, model] of cases) {
    it(`${name}: fetch rejection returns the UpstreamFailure and does not answer the client`, async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND')))
      const app = Fastify({ logger: false })
      app.decorateRequest('router', null as any)
      app.addHook('preHandler', async (req: any) => { req.router = testRouter })
      let returned: unknown
      app.post('/v1/messages', async (req, reply) => {
        returned = await fn(req, reply, model, { attribution })
        return reply.code(299).send('not answered by the forwarder')
      })
      await app.ready()
      const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","max_tokens":1}' })
      await app.close()
      vi.unstubAllGlobals()
      expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', errorMessage: 'getaddrinfo ENOTFOUND' }))
      expect(res.statusCode).toBe(299)
      expect(returned).toMatchObject({ status: 502, message: 'getaddrinfo ENOTFOUND' })
    })
  }
})

describe('forwardAnthropicOAuth trace reporting', () => {
  const run = async (upstream: Response, captureContent: boolean) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream))
    const entries: TraceEntry[] = []
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.post('/v1/messages', (req, reply) =>
      forwardAnthropicOAuth(req, reply, oauthModel, { attribution, trace: { traceId: 'tr-1', emit: (e) => entries.push(e), captureContent } }))
    const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x"}' })
    await app.close()
    vi.unstubAllGlobals()
    return { res, entries }
  }
  const sse =
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":16}}\n\n'

  it('reports the finished stream so the recap counts tokens and success', async () => {
    const { res, entries } = await run(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }), false)
    expect(res.body).toBe(sse)
    const ok = entries.find((e) => e.message === 'model:success')!
    expect(ok.details).toMatchObject({ inputTokens: 5, outputTokens: 16 })
    expect(ok.content).toBeUndefined()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'tr-1' }))
    const recap = buildRecap([{ panel: 'request', message: 'model:request', details: { provider: 'anthropic-oauth' } }, ...entries], 1)
    expect(recap.details).toMatchObject({ outcome: 'ok', attempts: 1, tokens: { input: 5, output: 16 } })
  })

  it('carries the answer text only when content capture is on', async () => {
    const { entries } = await run(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }), true)
    expect(entries.find((e) => e.message === 'model:success')!.content).toEqual({
      responseText: 'hi',
      responseJSON: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], stop_reason: null, usage: { input_tokens: 5, output_tokens: 16 } },
      chunks: expect.any(Array),
    })
  })

  it('recomposes tool calls from a stream split inside a multi-byte character, client bytes untouched (ROUT-892)', async () => {
    const stream = [
      '{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude","content":[],"usage":{"input_tokens":5,"output_tokens":1}}}',
      '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Meteo 🌦️"}}',
      '{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu","name":"weather","input":{}}}',
      '{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"Roma\\"}"}}',
      '{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
      '{"type":"message_stop"}',
    ].map((d) => `data: ${d}\n\n`).join('')
    const bytes = Buffer.from(stream)
    const cut = bytes.indexOf(Buffer.from('🌦')) + 2
    const body = new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, cut)); c.enqueue(bytes.subarray(cut)); c.close() } })
    const { res, entries } = await run(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }), true)
    expect(res.body).toBe(stream)
    const content = entries.find((e) => e.message === 'model:success')!.content as any
    expect(content.responseText).toBe('Meteo 🌦️')
    expect(content.responseJSON.stop_reason).toBe('tool_use')
    expect(content.responseJSON.content[1]).toEqual({ type: 'tool_use', id: 'tu', name: 'weather', input: { city: 'Roma' } })
    // The events as received, in order, each with its arrival time (ROUT-892 AC2).
    expect(content.chunks.map((c: { data: string }) => c.data)).toEqual(stream.split('\n\n').filter(Boolean).map((l) => l.slice(6)))
    expect(content.chunks.every((c: { at: number }) => typeof c.at === 'number' && c.at >= 0)).toBe(true)
  })

  it('a non-streaming body is captured as received (ROUT-892)', async () => {
    const message = { id: 'msg_2', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ciao' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } }
    const { entries } = await run(new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } }), true)
    expect(entries.find((e) => e.message === 'model:success')!.content).toEqual({ responseText: 'ciao', responseJSON: message })
  })

  it('reports an upstream error as model:error', async () => {
    const { entries } = await run(new Response('{"error":{"message":"nope"}}', { status: 500, headers: { 'content-type': 'application/json' } }), false)
    expect(entries.map((e) => e.message)).toEqual(['model:error'])
    expect(entries[0]!.details).toMatchObject({ error: expect.stringContaining('nope') })
  })
})

// ROUT-948: under an Orchestrator `request.router` is the Orchestrator; the record belongs to the attribution.
describe.each([
  ['forwardAnthropicOAuth', forwardAnthropicOAuth, oauthModel],
  ['forwardAnthropicApiKey', forwardAnthropicApiKey, { ...oauthModel, provider: 'anthropic' } as ModelConfig],
] as const)('pass-through attribution: %s', (_name, forward, model) => {
  const owner = {
    routerId: 'candidate-a', orchestratorId: 'orch', routedBy: 'exception' as const, endUserId: 'u-1', sessionId: 's-1',
    tags: { team: 'x' },
    token: { id: 'tok-o', token: 'sk-o', createdAt: '', experiment: { id: 'exp', variantId: 'var' } }, guardrailTriggered: 'rule', piiRedacted: ['EMAIL'], optimizerStats: [],
  }

  it.each([
    ['a success', () => Promise.resolve(new Response('{"usage":{"input_tokens":2,"output_tokens":1}}', { status: 200, headers: { 'content-type': 'application/json' } }))],
    ['an upstream error', () => Promise.resolve(new Response('{"error":{"message":"nope"}}', { status: 500, headers: { 'content-type': 'application/json' } }))],
    ['a network failure', () => Promise.reject(new Error('ECONNREFUSED'))],
  ] as const)('%s is recorded and reported to health under the attribution', async (_case, upstream) => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(upstream))
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter; req.token = { id: 'request-token' } })
    app.post('/v1/messages', (req, reply) => forward(req, reply, model, { attribution: owner }))
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x"}' })
    await app.close()
    vi.unstubAllGlobals()
    expect(mockTrackUsage).toHaveBeenCalledOnce()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining(owner))
    expect(mockHealth.mock.calls[0]![3]).toBe('candidate-a')
  })
})

// ROUT-713 AC5 / ROUT-710 regression: every verbatim pass-through lane reports to the trace, not just the OAuth one.
describe.each([
  ['forwardAnthropicOAuth (anthropic-oauth)', forwardAnthropicOAuth, oauthModel],
  ['forwardAnthropicApiKey (anthropic)', forwardAnthropicApiKey, { ...oauthModel, provider: 'anthropic' } as ModelConfig],
] as const)('pass-through trace parity: %s', (_name, forward, model) => {
  const run = async (upstream: Response | Error) => {
    vi.stubGlobal('fetch', upstream instanceof Error ? vi.fn().mockRejectedValue(upstream) : vi.fn().mockResolvedValue(upstream))
    const entries: TraceEntry[] = []
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.post('/v1/messages', (req, reply) =>
      forward(req, reply, model, { attribution, trace: { traceId: 'tr-9', emit: (e: TraceEntry) => entries.push(e) } }))
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x"}' })
    await app.close()
    vi.unstubAllGlobals()
    return entries
  }

  it('a successful call leaves a non-empty trace with tokens and the trace id on the usage record', async () => {
    const body = JSON.stringify({ type: 'message', usage: { input_tokens: 7, output_tokens: 3 } })
    const entries = await run(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.find((e) => e.message === 'model:success')!.details).toMatchObject({ inputTokens: 7, outputTokens: 3 })
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'tr-9', outcome: 'success' }))
  })

  it('marks billing subscription only on a subscription model (ROUT-1339)', async () => {
    const body = JSON.stringify({ type: 'message', usage: { input_tokens: 7, output_tokens: 3 } })
    const entries = await run(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }))
    expect(entries.find((e) => e.message === 'model:success')!.details.billing).toBe(model.provider === 'anthropic-oauth' ? 'subscription' : undefined)
  })

  it('a network failure still leaves a model:error entry', async () => {
    const entries = await run(new Error('ECONNRESET'))
    expect(entries.map((e) => e.message)).toEqual(['model:error'])
  })
  // ROUT-710: the verbatim lanes feed the provider breaker like the adapter lane does.
  const runStatus = async (upstream: Response | Error) => {
    await run(upstream)
    return mockHealth.mock.calls.map((c) => ({ ok: c[1], category: c[2]?.category }))
  }

  it('a successful call records success on the provider health', async () => {
    const calls = await runStatus(new Response('{"usage":{"input_tokens":1,"output_tokens":1}}', { status: 200, headers: { 'content-type': 'application/json' } }))
    expect(calls).toEqual([{ ok: true, category: undefined }])
  })

  it('a 429 records a rate-limit fault', async () => {
    const calls = await runStatus(new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } }))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.ok).toBe(false)
    expect(calls[0]!.category).toMatch(/rate/i)
  })

  it('a network failure records a fault', async () => {
    const calls = await runStatus(new Error('ECONNRESET'))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.ok).toBe(false)
  })
})

// ─── client disconnect mid-stream (ROUT-809) ──────────────────────────────────

describe('passthrough: client disconnect mid-stream', () => {
  const apiKeyModel: ModelConfig = { ...oauthModel, id: 'claude-key', provider: 'anthropic', apiKey: 'sk-ant-key' }

  for (const [name, model, forward] of [
    ['forwardAnthropicApiKey', apiKeyModel, forwardAnthropicApiKey],
    ['forwardAnthropicOAuth', oauthModel, forwardAnthropicOAuth],
  ] as const) {
    it(`${name}: cancels the upstream body and records clientAborted`, async () => {
      let cancelled!: () => void
      const upstreamCancelled = new Promise<void>((r) => { cancelled = r })
      // Upstream that sends one frame and then keeps generating until cancelled.
      const sse = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n')) },
        cancel() { cancelled() },
      })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })))
      const app = Fastify({ logger: false })
      app.decorateRequest('router', null as any)
      app.addHook('preHandler', async (req: any) => { req.router = testRouter })
      app.post('/v1/messages', (req, reply) => forward(req, reply, model, { attribution }))
      const addr = await app.listen({ port: 0, host: '127.0.0.1' })
      const { request } = await import('node:http')
      await new Promise<void>((resolve, reject) => {
        const req = request(`${addr}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
          res.once('data', () => { req.destroy(); resolve() })
        })
        req.on('error', () => {})
        req.on('timeout', reject)
        req.end(JSON.stringify({ model: 'x', stream: true, max_tokens: 10, messages: [] }))
      })
      await upstreamCancelled
      await vi.waitFor(() => expect(mockTrackUsage).toHaveBeenCalled())
      await app.close()
      vi.unstubAllGlobals()
      expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', clientAborted: true, inputTokens: 5 }))
    })
  }

  it('a completed stream carries no clientAborted', async () => {
    const sse = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"message_stop"}\n\n')); c.close() } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })))
    const app = await buildApp(oauthModel)
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","messages":[]}' })
    await app.close()
    vi.unstubAllGlobals()
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('clientAborted')
  })
})

// ─── ROUT-1199: quota headers on errors and the pause until the provider restores ─────────────
describe('429 on the verbatim lanes (ROUT-1199)', async () => {
  const { getProviderQuota, clearProviderQuota } = await import('../../budget/provider-quota.js')
  const A = 'anthropic-ratelimit-'
  const resetSec = Math.floor(Date.now() / 1000) + 600
  const headers = {
    'content-type': 'application/json',
    [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: String(resetSec),
    [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: String(resetSec),
    [`${A}unified-7d_opus-utilization`]: '0.2', [`${A}unified-7d_opus-reset`]: String(resetSec + 1000),
  }
  const answer429 = () => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}', { status: 429, headers })
  const model = (extra: object = {}) => ({ ...oauthModel, connectionId: 'c-oauth', ...extra }) as ModelConfig

  async function post(m: ModelConfig, via: 'oauth' | 'key') {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => answer429()))
    clearProviderQuota()
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.post('/v1/messages', async (req, reply) => {
      await (via === 'oauth' ? forwardAnthropicOAuth : forwardAnthropicApiKey)(req, reply, m, { attribution })
      return reply.code(299).send('x')
    })
    await app.ready()
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: '{"model":"x","max_tokens":10}' })
    await app.close()
    vi.unstubAllGlobals()
  }

  for (const via of ['oauth', 'key'] as const) {
    it(`${via}: records the readings of the 429 and reports the pause until the declared reset`, async () => {
      await post(model(), via)
      expect([...getProviderQuota('c-oauth').keys()].sort()).toEqual(['unified-5h', 'unified-7d_opus'])
      expect(getProviderQuota('c-oauth').get('unified-7d_opus')?.modelId).toBe('claude-max')
      expect(mockHealth).toHaveBeenCalledWith(expect.anything(), false,
        expect.objectContaining({ category: 'rate-limit', resetAt: resetSec * 1000, reason: 'provider-limit', origin: 'provider' }), 'proj-1', expect.anything())
    })

    it(`${via}: quota.header=false keeps the readings but the pause ignores the unified headers`, async () => {
      await post(model({ quotaHeader: false }), via)
      expect(getProviderQuota('c-oauth').size).toBe(2)
      const fault = mockHealth.mock.calls.at(-1)![2]!
      expect(fault).toEqual({ category: 'rate-limit' })
    })
  }
})

// ─── ROUT-1088 AC1: a successful OAuth answer records the unified windows (stream and non stream) ─
describe('quota readings of a successful verbatim answer (ROUT-1088)', async () => {
  const { clearProviderQuota } = await import('../../budget/provider-quota.js')
  const { defaultQuotaSources, listQuotaWindows } = await import('../../budget/quota-source.js')
  const A = 'anthropic-ratelimit-'
  const resetSec = Math.floor(Date.now() / 1000) + 3600
  const quotaHeaders = {
    [`${A}unified-status`]: 'allowed',
    [`${A}unified-5h-utilization`]: '0.42', [`${A}unified-5h-reset`]: String(resetSec),
    [`${A}unified-7d-utilization`]: '0.13', [`${A}unified-7d-reset`]: String(resetSec + 86400),
  }
  const answers = {
    json: () => new Response('{"type":"message","usage":{"input_tokens":3,"output_tokens":2}}', { status: 200, headers: { 'content-type': 'application/json', ...quotaHeaders } }),
    stream: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"message_stop"}\n\n')); c.close() } }),
      { status: 200, headers: { 'content-type': 'text/event-stream', ...quotaHeaders } }),
  }

  for (const mode of ['json', 'stream'] as const) {
    it(`${mode}: GET quota lists unified-5h and unified-7d with origin header, no pause`, async () => {
      clearProviderQuota()
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => answers[mode]()))
      const app = await buildApp({ ...oauthModel, connectionId: 'c-ok' } as ModelConfig)
      await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: `{"model":"x","messages":[],"stream":${mode === 'stream'}}` })
      await app.close()
      vi.unstubAllGlobals()
      // Same pipeline as GET /api/connections/:id/quota (getConnectionQuotaWindows) for a connection without declared or measured windows.
      const windows = listQuotaWindows(defaultQuotaSources([]), { connectionId: 'c-ok' }, new Date())
      expect(windows.map(w => [w.window, w.origin, w.used])).toEqual([['unified-5h', 'header', 42], ['unified-7d', 'header', 13]])
      const fault = mockHealth.mock.calls.at(-1)?.[2]
      expect(fault?.category).not.toBe('rate-limit')
    })
  }
})

describe('next turn after gateway reasoning, toward native Anthropic (ROUT-1334)', () => {
  const keyModel = { ...oauthModel, provider: 'anthropic' } as ModelConfig
  const sendVia = async (forward: typeof forwardAnthropicApiKey, model: ModelConfig, body: unknown) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"type":"message"}', { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const app = Fastify({ logger: false })
    app.decorateRequest('router', null as any)
    app.addHook('preHandler', async (req: any) => { req.router = testRouter })
    app.route({ method: 'POST', url: '/v1/messages', handler: (req, reply) => forward(req, reply, model, { attribution }) })
    await app.ready()
    await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) })
    await app.close()
    vi.unstubAllGlobals()
    return JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)
  }
  // The history an Anthropic client sends back after an Ollama turn converted with reasoningOutput standard.
  const history = {
    model: 'claude-sonnet-4-5', max_tokens: 100,
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'plan', signature: '' }, { type: 'text', text: '' }, { type: 'tool_use', id: 't1', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'only' }, { type: 'text', text: '' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'real', signature: 'sig' }, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: 'Hi' }] },
      { role: 'user', content: 'again' },
    ],
  }

  for (const [name, forward, model] of [['API key', forwardAnthropicApiKey, keyModel], ['OAuth', forwardAnthropicOAuth, oauthModel]] as const) {
    it(`${name}: drops unsigned thinking and empty text, keeps signed blocks`, async () => {
      const out = await sendVia(forward, model, history)
      expect(out.messages[1].content).toEqual([{ type: 'tool_use', id: 't1', name: 'f', input: {} }])
      expect(out.messages[3].content).toEqual([{ type: 'text', text: '(no content)' }])
      expect(out.messages[4]).toEqual(history.messages[4])
      expect(out.messages[0]).toEqual(history.messages[0])
    })
  }

  it('a history with nothing to drop is forwarded unchanged', async () => {
    const clean = { model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'text', text: 'a' }] }, { role: 'user', content: 'b' }] }
    expect(await sendVia(forwardAnthropicApiKey, keyModel, clean)).toEqual({ ...clean, model: 'claude-max' })
  })
})

// ─── reasoningOutput 'hide' on the verbatim forward (ROUT-1341) ───────────────

describe('forwardAnthropicOAuth hide', () => {
  const ev = (type: string, d: object): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`
  const sse =
    ev('message_start', { message: { usage: { input_tokens: 5 } } }) +
    ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }) +
    ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'secret' } }) +
    ev('content_block_stop', { index: 0 }) +
    ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }) +
    ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'call +39 333 123 4567' } }) +
    ev('content_block_stop', { index: 1 }) +
    ev('message_delta', { usage: { output_tokens: 16 } }) + ev('message_stop', {})

  const send = async (upstreamBody: string, contentType: string, options: Record<string, unknown>) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(upstreamBody, { status: 200, headers: { 'content-type': contentType } })))
    const app = Fastify({ logger: false })
    app.route({ method: 'POST', url: '/v1/messages', handler: async (req, reply) => forwardAnthropicOAuth(req, reply, oauthModel, { attribution, ...options }) })
    await app.ready()
    const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ model: 'x', max_tokens: 1, messages: [] }) })
    await app.close()
    vi.unstubAllGlobals()
    return res
  }

  it('drops thinking from the stream, renumbers, keeps usage; scrub and hide work together', async () => {
    const res = await send(sse, 'text/event-stream', { hide: true, scrub: { effective: { entities: ['PHONE'] } } })
    expect(res.body).not.toContain('thinking')
    expect(res.body).not.toContain('secret')
    expect(res.body).not.toContain('4567')
    expect(res.body).toContain('[PHONE_NUMBER]')
    expect([...res.body.matchAll(/"index":(\d+)/g)].map((m) => m[1]).every((i) => i === '0')).toBe(true)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 5, outputTokens: 16 }))
  })

  it('drops thinking from a JSON body, usage still recorded', async () => {
    const raw = JSON.stringify({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'hi' }], usage: { input_tokens: 9, output_tokens: 16 } })
    const res = await send(raw, 'application/json', { hide: true })
    expect(JSON.parse(res.body).content).toEqual([{ type: 'text', text: 'hi' }])
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 9, outputTokens: 16 }))
  })

  it('without hide the stream is byte-identical', async () => {
    expect((await send(sse, 'text/event-stream', {})).body).toBe(sse)
  })
})
