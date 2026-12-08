import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'
import { ProcessorRegistry, ServiceContainer, EventBus, type Processor } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// ROUT-947: through an Orchestrator, a candidate's failure on the verbatim Anthropic lane (/v1/messages to an
// `anthropic` model) moves on to the next candidate instead of reaching the client; usage is recorded on the
// candidate that made the call, with the orchestrator id. Real processors (routing, anthropic lane), real
// forwarders; only the provider HTTP call (fetch) and the usage writer are mocked.
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))

import { trackUsage } from '../usage/tracker.js'
import { anthropicTransportProcessors, buildAnthropicContext } from './lanes/anthropic.js'
import { runProxy, setProxyPipeline } from './run.js'
import { forwardToRouter } from '../routing/orchestrate.js'
import type { ProxyContext } from './context.js'
import { writeConfig } from '../config/loader.js'
import { routingModule } from '../routing/index.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ModelConfig, OrchestratorCandidateRef, RouterConfig } from '@routerly/shared'

const mockTrackUsage = vi.mocked(trackUsage)
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

type Answer = 'ok' | 'refuse' | 'down' | number

/** An Anthropic API-key model on its own host, so the fetch mock can tell the candidates apart. */
const anthropicModel = (host: string): ModelConfig => ({
  id: `anthropic/${host}`, name: host, provider: 'anthropic', endpoint: `https://${host}.example`, apiKey: 'k',
  cost: { inputPerMillion: 1, outputPerMillion: 2 },
})

function candidate(id: string, modelIds: string[], extra: Partial<RouterConfig> = {}): RouterConfig {
  return { id, name: id, tokens: [], members: [], models: modelIds.map((modelId) => ({ modelId })), ...extra }
}
const orchestratorOf = (refs: OrchestratorCandidateRef[]): RouterConfig => ({
  id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: refs, tokens: [], members: [], models: [],
})

const okBody = (host: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: host, content: [{ type: 'text', text: `from ${host}` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } })
const sse = (host: string) => [
  `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: host, usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`,
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `from ${host}` } })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
  `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
].join('')

/** Stubs fetch: each host answers as configured; returns the hosts called, in order. */
function stubUpstream(answers: Record<string, Answer>): string[] {
  const called: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const host = new URL(url).hostname.split('.')[0]!
    called.push(host)
    const a = answers[host] ?? 'ok'
    if (a === 'down') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    if (a === 'refuse') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: 'content_filter', message: `refused by ${host}` } }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    if (typeof a === 'number') {
      return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `${a} from ${host}` } }), { status: a, headers: { 'content-type': 'application/json' } })
    }
    const stream = JSON.parse(String(init.body)).stream === true
    return stream
      ? new Response(sse(host), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify(okBody(host)), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  return called
}

async function seed(models: ModelConfig[], routers: RouterConfig[]): Promise<void> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', routers)
}

async function buildPipeline(extra: Processor<ProxyContext>[] = []): Promise<ProcessorRegistry<ProxyContext>> {
  const reg = new ProcessorRegistry<ProxyContext>()
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, reg)
  await routingModule.register({ container, events: new EventBus() })
  for (const p of [...anthropicTransportProcessors, ...extra]) reg.contribute(p)
  setProxyPipeline(reg)
  return reg
}

/** POST /v1/messages with the token of `router`, through the real route shape (buildAnthropicContext + runProxy). */
async function call(router: RouterConfig, stream = false) {
  const reg = await buildPipeline()
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as never)
  app.addHook('preHandler', async (req) => { (req as unknown as { router: RouterConfig }).router = router })
  app.post('/v1/messages', async (req, reply) => {
    await runProxy(reg, buildAnthropicContext(req, reply))
    return reply
  })
  await app.ready()
  const res = await app.inject({
    method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify({ model: 'claude', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }], ...(stream ? { stream: true } : {}) }),
  })
  await app.close()
  return res
}

const usage = () => mockTrackUsage.mock.calls.map((c) => c[0] as { routerId: string; orchestratorId?: string; outcome: string; model: ModelConfig })

describe('orchestrator over the verbatim Anthropic lane (ROUT-947)', () => {
  async function twoCandidates(a: Partial<RouterConfig> = {}, refs?: (aId: string, bId: string) => OrchestratorCandidateRef[]) {
    const ma = anthropicModel(`a${randomUUID().slice(0, 8)}`); const mb = anthropicModel(`b${randomUUID().slice(0, 8)}`)
    const ra = candidate(`ra-${randomUUID()}`, [ma.id], a); const rb = candidate(`rb-${randomUUID()}`, [mb.id])
    const orch = orchestratorOf(refs ? refs(ra.id, rb.id) : [{ routerId: ra.id }, { routerId: rb.id }])
    await seed([ma, mb], [orch, ra, rb])
    return { ma, mb, ra, rb, orch, hostA: ma.name, hostB: mb.name }
  }

  it.each([false, true])('a 500 from the first candidate is not sent to the client: the next candidate answers (stream=%s)', async (stream) => {
    const { orch, ra, rb, hostA, hostB } = await twoCandidates()
    const called = stubUpstream({ [hostA]: 500 })

    const res = await call(orch, stream)

    expect(called).toEqual([hostA, hostB])
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(`from ${hostB}`)
    // Usage on the candidate that made each call, with the orchestrator: none on the orchestrator itself.
    const rows = usage()
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ routerId: ra.id, orchestratorId: orch.id, outcome: 'error' }),
      expect.objectContaining({ routerId: rb.id, orchestratorId: orch.id, outcome: 'success' }),
    ]))
    expect(rows.some((r) => r.routerId === orch.id)).toBe(false)
  })

  it.each([429, 401, 400, 'down'] as const)('a %s from the first candidate falls back to the next one', async (answer) => {
    const { orch, hostA, hostB } = await twoCandidates()
    const called = stubUpstream({ [hostA]: answer })
    const res = await call(orch)
    expect(called).toEqual([hostA, hostB])
    expect(res.statusCode).toBe(200)
    expect(res.json().content[0].text).toBe(`from ${hostB}`)
  })

  // Exhaustion follows the one decision of ROUT-1002 (reverse-proxy/exhaustion.ts): a transient failure gives a retriable status naming the last failure.
  it('every candidate fails: the client gets a retriable error naming the last candidate\'s provider failure', async () => {
    const { orch, hostA, hostB } = await twoCandidates()
    const called = stubUpstream({ [hostA]: 500, [hostB]: 503 })
    const res = await call(orch)
    expect(called).toEqual([hostA, hostB])
    expect(res.statusCode).toBe(503)
    expect(res.json().error.message).toContain(`503 from ${hostB}`)
  })

  it('every candidate fails with a deterministic 4xx: the client gets the provider error of the last one', async () => {
    const { orch, hostA, hostB } = await twoCandidates()
    stubUpstream({ [hostA]: 400, [hostB]: 400 })
    const res = await call(orch)
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toBe(`400 from ${hostB}`)
  })

  it('the next candidate is over its orchestrator limit: it is not called and the error names the first candidate\'s failure', async () => {
    const { orch, hostA } = await twoCandidates({}, (aId, bId) => [
      { routerId: aId }, { routerId: bId, limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 0 }] },
    ])
    const called = stubUpstream({ [hostA]: 500 })
    const res = await call(orch)
    expect(called).toEqual([hostA])
    expect(res.statusCode).toBe(503)
    expect(res.json().error.message).toContain(`500 from ${hostA}`)
  })

  it('a candidate with several models tries its own models first, then the next candidate', async () => {
    const m1 = anthropicModel(`a${randomUUID().slice(0, 8)}`); const m2 = anthropicModel(`c${randomUUID().slice(0, 8)}`); const mb = anthropicModel(`b${randomUUID().slice(0, 8)}`)
    const ra = candidate(`ra-${randomUUID()}`, [m1.id, m2.id]); const rb = candidate(`rb-${randomUUID()}`, [mb.id])
    const orch = orchestratorOf([{ routerId: ra.id }, { routerId: rb.id }])
    await seed([m1, m2, mb], [orch, ra, rb])
    const called = stubUpstream({ [m1.name]: 500, [m2.name]: 500 })
    const res = await call(orch)
    expect(called.slice(-1)).toEqual([mb.name])
    expect(called.slice(0, 2).sort()).toEqual([m1.name, m2.name].sort())
    expect(res.statusCode).toBe(200)
  })

  it.each([false, true])('a moderation refusal of the first candidate with "switch model on refusal" off is final (stream=%s)', async (stream) => {
    const { orch, hostA } = await twoCandidates({ moderationFallback: false })
    const called = stubUpstream({ [hostA]: 'refuse' })
    const res = await call(orch, stream)
    expect(called).toEqual([hostA])
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toContain(`refused by ${hostA}`)
  })

  it('a moderation refusal of the first candidate with "switch model on refusal" on goes to the next candidate', async () => {
    const { orch, hostA, hostB } = await twoCandidates({ moderationFallback: true })
    const called = stubUpstream({ [hostA]: 'refuse' })
    const res = await call(orch)
    expect(called).toEqual([hostA, hostB])
    expect(res.statusCode).toBe(200)
  })

  it('a direct call to a plain router is unchanged: the error names its provider failure, usage on the router', async () => {
    const { ra, hostA } = await twoCandidates()
    const called = stubUpstream({ [hostA]: 500 })
    const res = await call(ra)
    expect(called).toEqual([hostA])
    expect(res.statusCode).toBe(503)
    expect(res.json().error.message).toContain(`500 from ${hostA}`)
    expect(usage()).toEqual([expect.objectContaining({ routerId: ra.id, outcome: 'error' })])
    expect(usage()[0]!.orchestratorId).toBeUndefined()
  })
})

describe('orchestrator candidate state (ROUT-947)', () => {
  it('the fallback strategy of a failed candidate is not inherited by the next one', async () => {
    const ra = candidate(`ra-${randomUUID()}`, ['x']); const rb = candidate(`rb-${randomUUID()}`, ['y'])
    const orch = orchestratorOf([{ routerId: ra.id }, { routerId: rb.id }])
    await writeConfig('routers', [orch, ra, rb])
    const seen: Record<string, string | undefined> = {}
    // Stand-ins for routing.prepare (A's profile sets abort, B's sets nothing) and routing.execute (A fails, B answers).
    const reg = new ProcessorRegistry<ProxyContext>()
    reg.contribute({ id: 'test:prepare', phase: 'routing.prepare', run(ctx) { if (ctx.router.id === ra.id) ctx.fallbackStrategy = 'abort' } })
    reg.contribute({
      id: 'test:execute', phase: 'routing.execute',
      run(ctx) {
        seen[ctx.router.id] = ctx.fallbackStrategy
        if (ctx.router.id === rb.id) ctx.result = { kind: 'json', body: {} }
      },
    })
    const ctx = { protocol: 'anthropic', log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }, router: orch, routerId: orch.id, traceId: 't', original: {}, request: {}, stream: false, passthrough: false } as unknown as ProxyContext
    await forwardToRouter(orch, ctx, reg)
    expect(seen).toEqual({ [ra.id]: 'abort', [rb.id]: undefined })
    expect(ctx.result).toMatchObject({ kind: 'json' })
  })
})
