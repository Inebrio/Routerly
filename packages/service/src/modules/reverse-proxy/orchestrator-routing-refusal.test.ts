import { randomUUID } from 'node:crypto'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ProcessorRegistry, ServiceContainer, EventBus } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'

// Orchestrator whose child routers refuse at routing (ROUT-1001): the answer is the shared exhaustion decision,
// a 429 with Retry-After when one child has something that ends with time, a non-retriable 503 otherwise.
const refusals = new Map<string, Error>()
vi.mock('../routing/router.js', () => ({
  routeRequest: vi.fn(async (_request: unknown, router: { id: string }) => { throw refusals.get(router.id) }),
}))
vi.mock('./execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./execute.js')>()
  return { ...actual, llmChat: vi.fn(), llmStream: vi.fn() }
})

import { openaiAttempt, openaiUpstream } from './lanes/openai.js'
import { llmChat } from './execute.js'
import { setProxyPipeline } from './run.js'
import type { ProxyContext } from './context.js'
import { writeConfig } from '../config/loader.js'
import { routingModule } from '../routing/index.js'
import { RoutingExhaustedError } from '../routing/exhausted.js'
import type { RouterConfig } from '@routerly/shared'

afterEach(() => { vi.clearAllMocks(); refusals.clear() })

async function setup(children: Error[]) {
  const container = new ServiceContainer()
  const reg = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, reg)
  await routingModule.register({ container, events: new EventBus() })
  reg.contribute(openaiUpstream)
  reg.contribute(openaiAttempt)
  setProxyPipeline(reg)
  const routers: RouterConfig[] = children.map((err) => {
    const id = `r-${randomUUID()}`
    refusals.set(id, err)
    return { id, name: id, tokens: [], members: [], models: [{ modelId: `m-${id}` }] }
  })
  const orchestrator: RouterConfig = { id: `o-${randomUUID()}`, name: 'o', kind: 'orchestrator', candidates: routers.map((r) => ({ routerId: r.id })), tokens: [], members: [], models: [] }
  await writeConfig('routers', [orchestrator, ...routers])
  return {
    protocol: 'openai', log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, router: orchestrator, routerId: orchestrator.id, traceId: `t-${orchestrator.id}`,
    original: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    request: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    stream: false, passthrough: false,
  } as unknown as ProxyContext
}

const deterministic = () => new RoutingExhaustedError('all_models_excluded_by_policies', [], { a: ['context'] }, [])
const cooled = () => new RoutingExhaustedError('all_models_excluded_by_policies',
  [{ modelId: 'c', level: 'connection', reason: 'cooldown', until: Date.now() + 30_000 }], { b: ['capability'] }, [])

describe('orchestrator whose child routers refuse at routing (ROUT-1001)', () => {
  it('one child cooled, one deterministic: 429 with Retry-After to the cooldown end', async () => {
    const ctx = await setup([deterministic(), cooled()])
    await openaiAttempt.run(ctx)
    expect(vi.mocked(llmChat)).not.toHaveBeenCalled()
    const result = ctx.result as { status: number; headers: Record<string, string> }
    expect(result.status).toBe(429)
    expect(Number(result.headers['retry-after'])).toBeGreaterThanOrEqual(29)
    expect(Number(result.headers['retry-after'])).toBeLessThanOrEqual(30)
    expect(result.headers['x-should-retry']).toBeUndefined()
  })

  it('every child deterministic: 503 the client must not retry', async () => {
    const ctx = await setup([deterministic(), deterministic()])
    await openaiAttempt.run(ctx)
    expect(ctx.result).toMatchObject({ kind: 'block', status: 503, headers: { 'x-should-retry': 'false' }, body: { error: { type: 'server_error' } } })
  })
})
