import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared'
import type { ExperimentConfig, ModelConfig, RouterConfig, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { loadSecret } from '../auth/jwt.js'
import { loadCredentialKey } from '../../lib/crypto-cred.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { computeExperimentMetrics } from './metrics.js'

// ROUT-1121: every lane that writes a usage record takes the attribution from the token the call authenticated with.
// The adapter lanes, the forwarding lanes and the migration have their own tests; these cover the remaining write
// points: the generic pass-through (/v1/embeddings and the other model paths), the raw-forward fallback of a
// pass-through router reached with a token (routing/index.ts forwardPassthroughFallback), the records written in
// usage.finalize (blocked call, router without models), and the embedding calls of the semantic guardrail and of the
// semantic-intent policy. The whole server runs, from the bearer token to the usage file, against a local upstream.

let upstreamUrl: string
let upstream: Server
let closedUrl: string
let app: Awaited<ReturnType<typeof buildServer>>
const realFetch = globalThis.fetch
/** Where api.openai.com / api.anthropic.com go for the pass-through router (its upstream base is fixed). */
let passthroughBase: string

const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const raw = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(raw) as Record<string, unknown> } catch { return {} }
}

/** A provider that answers by the model the body names: a name containing `fail` gets a 500. */
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req)
  const model = String(body.model ?? '')
  if (model.includes('fail')) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }))
    return
  }
  const path = (req.url ?? '').split('?')[0]
  if (path === '/v1/embeddings') {
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list', model,
      data: inputs.map((_, index) => ({ object: 'embedding', index, embedding: [1, 0, 0] })),
      usage: { prompt_tokens: 3, total_tokens: 3 },
    }))
    return
  }
  if (path === '/v1/audio/speech') {
    // A body sent in pieces: the pass-through pipes it without waiting for the end.
    res.writeHead(200, { 'content-type': 'audio/mpeg' })
    res.write(Buffer.from('ID3'))
    setTimeout(() => res.end(Buffer.from('frame')), 10)
    return
  }
  if (path === '/v1/chat/completions' || path === '/v1/messages') {
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: 'Hello' } }] })}\n\n`)
      res.end(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'c1', object: 'chat.completion', created: 0, model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    }))
    return
  }
  res.writeHead(404).end()
}

beforeAll(async () => {
  upstream = createServer((req, res) => { void handle(req, res) })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const closed = createServer()
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
  closedUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`
  await new Promise((r) => closed.close(r))
  passthroughBase = upstreamUrl
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const fixed = url.replace(/^https:\/\/api\.(openai|anthropic)\.com/, () => passthroughBase)
    return realFetch(fixed === url ? input : fixed, init)
  })
  await loadSecret()
  await loadCredentialKey()
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal', dashboardEnabled: false })
  app = await buildServer()
})
afterAll(async () => {
  await app.close()
  vi.unstubAllGlobals()
  upstream.closeAllConnections()
  await new Promise((r) => upstream.close(r))
})
afterEach(async () => {
  passthroughBase = upstreamUrl
  await writeConfig('experiments', [])
})

const now = '2026-01-01T00:00:00Z'
const uid = (p: string) => `${p}-${randomUUID().slice(0, 8)}`

function model(extra: Partial<ModelConfig> = {}): ModelConfig {
  const id = `openai/${uid('m')}`
  return { id, name: id, provider: 'openai', endpoint: `${upstreamUrl}/v1`, apiKey: 'k', cost: { inputPerMillion: 1, outputPerMillion: 2 }, ...extra }
}
function router(models: string[], extra: Partial<RouterConfig> = {}): RouterConfig {
  const id = uid('r')
  return { id, name: id, tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [], models: models.map((modelId) => ({ modelId })), ...extra }
}

interface Experiment { config: ExperimentConfig; bearer: string; expected: { tokenId: string; experimentId: string; experimentVariantId: string; experimentPick: string } }

/** Seeds the models and the routers, and an experiment with one variant on `target`: its token always draws that variant. */
async function seed(target: RouterConfig, models: ModelConfig[], others: RouterConfig[] = []): Promise<Experiment> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', [...(await readConfig('connections')), ...connections])
  await writeConfig('instances', [...(await readConfig('instances')), ...instances])
  await writeConfig('routers', [...(await readConfig('routers')), target, ...others])
  const config: ExperimentConfig = {
    id: uid('exp'), name: uid('exp'), rotation: 'round-robin', createdAt: now,
    variants: [{ id: uid('var'), routerId: target.id }],
    tokens: [{ id: uid('tok-exp'), token: `t-${uid('exp')}`, createdAt: now }],
  }
  await writeConfig('experiments', [config])
  return {
    config,
    bearer: config.tokens[0]!.token,
    expected: { tokenId: config.tokens[0]!.id, experimentId: config.id, experimentVariantId: config.variants[0]!.id, experimentPick: 'only_variant' },
  }
}

const ofRouter = async (r: RouterConfig): Promise<UsageRecord[]> => (await readConfig('usage')).filter((u) => u.routerId === r.id)
/** Waits for `count` records of the router, then a little more so that an unwanted extra one would show. */
async function records(r: RouterConfig, count: number): Promise<UsageRecord[]> {
  await vi.waitFor(async () => expect((await ofRouter(r)).length).toBeGreaterThanOrEqual(count), { timeout: 5000 })
  await new Promise((res) => setTimeout(res, 50))
  const found = await ofRouter(r)
  expect(found).toHaveLength(count)
  return found
}

const post = (bearer: string, url: string, payload: object) =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, payload })
const chat = (stream: boolean, modelName = 'gpt-4o', text = 'hi') =>
  ({ model: modelName, ...(stream ? { stream: true } : {}), messages: [{ role: 'user', content: text }] })

describe('generic pass-through (api-reverse-proxy/passthrough.ts)', () => {
  it('/v1/embeddings answered: the record carries the experiment and the variant', async () => {
    const m = model(); const r = router([m.id])
    const exp = await seed(r, [m])

    const res = await post(exp.bearer, '/v1/embeddings', { model: m.id, input: 'hello' })

    expect(res.statusCode).toBe(200)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, requestType: 'embedding', outcome: 'success', modelId: m.id })
  })

  it('/v1/embeddings with the upstream in error: the error record carries them too', async () => {
    const m = model({ upstreamModelId: 'emb-fail' }); const r = router([m.id])
    const exp = await seed(r, [m])

    const res = await post(exp.bearer, '/v1/embeddings', { model: m.id, input: 'hello' })

    expect(res.statusCode).toBe(500)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, requestType: 'embedding', outcome: 'error', errorMessage: 'upstream responded 500' })
  })

  it('/v1/embeddings with the upstream unreachable: 502 and a tagged error record', async () => {
    const m = model({ endpoint: `${closedUrl}/v1` }); const r = router([m.id])
    const exp = await seed(r, [m])

    const res = await post(exp.bearer, '/v1/embeddings', { model: m.id, input: 'hello' })

    expect(res.statusCode).toBe(502)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, requestType: 'embedding', outcome: 'error' })
  })

  it('a body streamed in pieces (/v1/audio/speech): the record carries them', async () => {
    const m = model(); const r = router([m.id])
    const exp = await seed(r, [m])

    const res = await post(exp.bearer, '/v1/audio/speech', { model: m.id, input: 'hello', voice: 'alloy' })

    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('ID3frame')
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, requestType: 'audio', outcome: 'success' })
  })
})

describe('pass-through router reached with a token (forwardPassthroughFallback -> forwardPassthroughRaw)', () => {
  const passthroughRouter = (extra: Partial<RouterConfig> = {}) =>
    router([PASSTHROUGH_MODEL_ID], { kind: 'passthrough', slug: uid('slug'), ...extra })

  it.each([false, true])('/v1/chat/completions answered (stream=%s): the record carries the experiment and the variant', async (stream) => {
    const r = passthroughRouter()
    const exp = await seed(r, [])

    const res = await post(exp.bearer, '/v1/chat/completions', chat(stream))

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('Hello')
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'success', modelId: 'gpt-4o', requestType: 'chat' })
  })

  it.each([false, true])('/v1/messages answered (stream=%s): the record carries them', async (stream) => {
    const r = passthroughRouter()
    const exp = await seed(r, [])

    const res = await post(exp.bearer, '/v1/messages', { ...chat(stream, 'claude-x'), max_tokens: 16 })

    expect(res.statusCode).toBe(200)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'success', modelId: 'claude-x' })
  })

  it.each([false, true])('upstream in error (stream=%s): the error record carries them', async (stream) => {
    const r = passthroughRouter()
    const exp = await seed(r, [])

    const res = await post(exp.bearer, '/v1/chat/completions', chat(stream, 'gpt-fail'))

    expect(res.statusCode).toBe(500)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'error', modelId: 'gpt-fail' })
  })

  it.each([
    ['/v1/chat/completions', false], ['/v1/chat/completions', true],
    ['/v1/messages', false], ['/v1/messages', true],
    ['/v1/responses', false], ['/v1/responses', true],
  ])('%s blocked by a guardrail (stream=%s): one blocked record, outside the comparison', async (url, stream) => {
    const r = passthroughRouter({ securityEnabled: true, guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['forbidden'] } }] } })
    const exp = await seed(r, [])
    passthroughBase = closedUrl // a forwarded call would answer 502 and leave an error record
    const text = 'a forbidden word'
    const payload = url === '/v1/responses'
      ? { model: 'gpt-4o', stream, input: text }
      : { ...chat(stream, 'gpt-4o', text), ...(url === '/v1/messages' ? { max_tokens: 16 } : {}) }

    expect((await post(exp.bearer, url, payload)).statusCode).toBe(200)

    const found = await records(r, 1)
    expect(found[0]).toMatchObject({ ...exp.expected, outcome: 'blocked', callType: 'guardrail', modelId: 'gpt-4o' })
    expect(computeExperimentMetrics(exp.config, found)).toMatchObject({ totalCalls: 0, uncountedRecords: 1 })
  })

  it('upstream unreachable: 502 and a tagged error record', async () => {
    const r = passthroughRouter()
    const exp = await seed(r, [])
    passthroughBase = closedUrl

    const res = await post(exp.bearer, '/v1/chat/completions', chat(false))

    expect(res.statusCode).toBe(502)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'error' })
  })
})

describe('records written in usage.finalize', () => {
  it('router without models: the 503 error record carries the experiment and the variant', async () => {
    const r = router([])
    const exp = await seed(r, [])

    const res = await post(exp.bearer, '/v1/chat/completions', chat(false))

    expect(res.statusCode).toBe(503)
    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'error', errorMessage: 'no_models_available', modelId: 'unknown' })
  })

  it('call over the limit: the blocked record carries them', async () => {
    const m = model(); const r = router([], { models: [{ modelId: m.id, limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }] }] })
    const exp = await seed(r, [m])

    expect((await post(exp.bearer, '/v1/chat/completions', chat(false))).statusCode).toBe(200)
    await records(r, 1)
    const res = await post(exp.bearer, '/v1/chat/completions', chat(false))

    expect(res.statusCode).toBe(429)
    const found = await records(r, 2)
    expect(found[0]).toMatchObject({ ...exp.expected, outcome: 'success' })
    expect(found[1]).toMatchObject({ ...exp.expected, outcome: 'blocked', blockedBy: 'budget', callType: 'completion' })
  })

  it('blocked by a guardrail: the blocked record carries them', async () => {
    const m = model()
    const r = router([m.id], { securityEnabled: true, guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['forbidden'] } }] } })
    const exp = await seed(r, [m])

    await post(exp.bearer, '/v1/chat/completions', chat(false, 'gpt-4o', 'a forbidden word'))

    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ ...exp.expected, outcome: 'blocked', callType: 'guardrail' })
  })
})

describe('embedding calls made for the request', () => {
  it('the semantic guardrail: its embedding record carries the experiment and the variant', async () => {
    const chatModel = model(); const emb = model({ upstreamModelId: 'text-embedding-3-small' })
    const r = router([chatModel.id], {
      securityEnabled: true,
      guardrails: { rules: [{ type: 'semantic', target: 'request', block: false, log: true, config: { embeddingModelId: emb.id, examples: ['forbidden topic'] } }] },
    })
    const exp = await seed(r, [chatModel, emb])

    expect((await post(exp.bearer, '/v1/chat/completions', chat(false))).statusCode).toBe(200)

    const found = await records(r, 2)
    const embedding = found.find((u) => u.requestType === 'embedding')
    expect(embedding).toMatchObject({ ...exp.expected, callType: 'guardrail', modelId: emb.id, outcome: 'success' })
    expect(found.find((u) => u.callType === 'completion')).toMatchObject({ ...exp.expected, outcome: 'success' })
  })

  it('the semantic-intent policy: its embedding record carries them', async () => {
    const chatModel = model(); const other = model(); const emb = model()
    const r = router([chatModel.id, other.id], {
      policies: [{
        type: 'semantic-intent', enabled: true,
        config: { embedding_provider: 'openai', embedding_model: emb.id, intents: { greet: { examples: ['hello'], candidate_models: [chatModel.id] } } },
      }],
    })
    const exp = await seed(r, [chatModel, other, emb])

    expect((await post(exp.bearer, '/v1/chat/completions', chat(false))).statusCode).toBe(200)

    const found = await records(r, 2)
    expect(found.find((u) => u.callType === 'routing')).toMatchObject({ ...exp.expected, requestType: 'embedding', outcome: 'success' })
    expect(found.find((u) => u.callType === 'completion')).toMatchObject({ ...exp.expected, outcome: 'success' })
  })
})

describe('a router token on the same lanes', () => {
  it('leaves no experiment field on the record', async () => {
    const m = model(); const r = router([m.id])
    await seed(r, [m])

    await post(r.tokens[0]!.token, '/v1/embeddings', { model: m.id, input: 'hello' })

    const [rec] = await records(r, 1)
    expect(rec).toMatchObject({ tokenId: r.tokens[0]!.id })
    expect(rec).not.toHaveProperty('experimentId')
    expect(rec).not.toHaveProperty('experimentVariantId')
    expect(rec).not.toHaveProperty('experimentPick')
  })
})
