import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../../core/index.js'
import { PROXY_PIPELINE } from '../../../core/tokens.js'
import { routingModule } from '../../routing/index.js'
import { optimizerCoreModule } from '../../optimizers/core.js'
import { ccrModule } from '../../optimizers/ccr/index.js'
import { compactorModule } from '../../compactor/index.js'
import { anthropicTransportProcessors } from '../lanes/anthropic.js'
import { setProxyPipeline } from '../run.js'
import type { ProxyContext } from '../context.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { anthropicRoutes } from '../../api-reverse-proxy/anthropic.js'
import { taskRequest, followUpRequest, TASK_STEPS, FILE_TEXT } from './fixture.js'
import { FakeAnthropic, CACHE_TTL_MS, prefixViolations } from './fake-anthropic.js'

// Regression of the cache prefix. The real pipeline runs (routing, optimizers, compactor and the
// Anthropic lane) behind the real POST /v1/messages route. The only stub is `fetch`, the last call
// before the provider: a fake Anthropic that simulates the prompt cache and records the bytes sent.
// Auth is replaced by the router that the route receives (auth has its own tests).

function anthropicModel(id: string, cost = { inputPerMillion: 1, outputPerMillion: 5 }): ModelConfig {
  return {
    id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com', apiKey: 'sk-ant-test-not-real',
    cost, contextWindow: 200_000,
  }
}

function routerWith(id: string, modelIds: string[], extra: Partial<RouterConfig> = {}): RouterConfig {
  return { id, name: id, tokens: [], members: [], models: modelIds.map((modelId) => ({ modelId })), ...extra } as RouterConfig
}

// The config files are written directly, so no write listener runs while a test is being set up.
// The home is isolated per test process (test-setup.ts), so the files are rewritten per test.
function seed(models: ModelConfig[], router: RouterConfig): void {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  const dir = join(process.env.ROUTERLY_HOME!, 'config')
  mkdirSync(dir, { recursive: true })
  const files: Record<string, unknown> = { connections, instances, routers: [router] }
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 })
  }
}

/** The real pipeline, assembled the way the service does: one registry, every module contributes into it. */
async function buildPipeline(): Promise<void> {
  const container = new ServiceContainer()
  const events = new EventBus()
  const pipeline = new ProcessorRegistry<ProxyContext>()
  container.register(PROXY_PIPELINE, pipeline)
  for (const p of anthropicTransportProcessors) pipeline.contribute(p)
  await routingModule.register({ container, events })
  await optimizerCoreModule.register({ container, events })
  await ccrModule.register({ container, events })
  await compactorModule.register({ container, events })
  setProxyPipeline(pipeline)
}

async function appFor(router: RouterConfig) {
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as any)
  app.decorateRequest('token', null as any)
  app.addHook('preHandler', async (req: any) => {
    req.router = router
    req.token = undefined
  })
  await app.register(anthropicRoutes)
  await app.ready()
  return app
}

interface RunOptions {
  /** Called before each of the task's requests with its step (0-based). */
  beforeStep?: (step: number) => void
}

async function send(app: Awaited<ReturnType<typeof appFor>>, body: Record<string, unknown>): Promise<void> {
  const res = await app.inject({
    method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body),
  })
  expect(res.statusCode, res.body).toBe(200)
}

/** Sends the whole task through /v1/messages and returns the bodies the client sent. */
async function runTask(app: Awaited<ReturnType<typeof appFor>>, model: string, opts: RunOptions = {}): Promise<Record<string, unknown>[]> {
  const sent: Record<string, unknown>[] = []
  for (let step = 0; step < TASK_STEPS; step++) {
    opts.beforeStep?.(step)
    const body = taskRequest(model, step)
    sent.push(body)
    await send(app, body)
  }
  return sent
}

let fake: FakeAnthropic

beforeEach(async () => {
  fake = new FakeAnthropic()
  vi.stubGlobal('fetch', fake.fetch)
  await buildPipeline()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('cache prefix regression (real /v1/messages pipeline, fake Anthropic upstream)', () => {
  it('a router with every switch off sends the client body byte for byte, and the prefix is never rewritten', async () => {
    const router = routerWith('r-direct', ['claude-a'])
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    const sent = await runTask(app, 'claude-a')
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    // Identical to a direct call: the same bytes that the client produced reach the provider.
    fake.requests.forEach((seen, i) => {
      expect(JSON.stringify(seen.body)).toBe(JSON.stringify(sent[i]))
    })
    expect(prefixViolations(fake.requests)).toEqual([])
    // The cache is really used: every follow-up request reads the prefix written by the one before.
    expect(fake.requests[1]!.usage.cache_read_input_tokens).toBeGreaterThan(0)
    expect(fake.requests[2]!.usage.cache_read_input_tokens).toBeGreaterThan(fake.requests[1]!.usage.cache_read_input_tokens)
  })

  // A cheaper model joins the router after the first request, so the `cheapest` policy prefers it
  // from the second one on. No tie: ties are drawn at random and the candidates have no fixed order.
  async function runTaskWithCheaperModelJoining(keepModelInToolLoop: boolean): Promise<string[]> {
    const router = routerWith(`r-keep-${keepModelInToolLoop}`, ['claude-a'], {
      keepModelInToolLoop, policies: [{ type: 'cheapest', enabled: true, config: {} }],
    })
    seed([anthropicModel('claude-a'), anthropicModel('claude-b', { inputPerMillion: 0.1, outputPerMillion: 0.5 })], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a', { beforeStep: (step) => { if (step === 1) router.models.push({ modelId: 'claude-b' }) } })
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    return fake.requests.map((r) => r.model)
  }

  it('keepModelInToolLoop on, two models: the task keeps the model of its first request', async () => {
    expect(await runTaskWithCheaperModelJoining(true)).toEqual(['claude-a', 'claude-a', 'claude-a'])
    expect(prefixViolations(fake.requests)).toEqual([])
  })

  it('negative case: keepModelInToolLoop off, the model switch inside the task is reported and the history is not rewritten', async () => {
    expect(await runTaskWithCheaperModelJoining(false)).toEqual(['claude-a', 'claude-b', 'claude-b'])
    expect(prefixViolations(fake.requests)).toEqual([{ kind: 'model-switch', index: 1 }])
    // The new model has no cache of this prefix: it is paid again.
    expect(fake.requests[1]!.usage.cache_read_input_tokens).toBe(0)
  })

  it('a pause longer than the cache TTL expires the cache without rewriting the prefix', async () => {
    const router = routerWith('r-ttl', ['claude-a'])
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a', {
      beforeStep: (step) => { if (step === 2) fake.now += CACHE_TTL_MS + 1_000 },
    })
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    // Within the TTL the second request reads the cache; after the pause nothing is read and the prefix is written again.
    expect(fake.requests[1]!.usage.cache_read_input_tokens).toBeGreaterThan(0)
    expect(fake.requests[2]!.usage.cache_read_input_tokens).toBe(0)
    expect(fake.requests[2]!.usage.cache_creation_input_tokens).toBeGreaterThan(0)
    expect(prefixViolations(fake.requests)).toEqual([])
  })

  // Negative cases: the real pipeline with a policy that rewrites the history. The check must
  // report the broken prefix, so the cases above would fail if such a rewrite happened to them.
  it('negative case: a compactor that clears old tool results is reported as a broken prefix', async () => {
    const router = routerWith('r-compact', ['claude-a'], {
      compactor: { enabled: true, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true, keep: 1 }] },
    })
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a')
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    // The second tool result arrives with the third request: only then is the first one old.
    expect(JSON.stringify(fake.requests[1]!.body)).toContain(JSON.stringify(FILE_TEXT))
    expect(JSON.stringify(fake.requests[2]!.body)).not.toContain(JSON.stringify(FILE_TEXT))
    const violations = prefixViolations(fake.requests)
    expect(violations).toEqual([{ kind: 'prefix-rewritten', index: 2, at: expect.any(Number) }])
    // The first unit that changed is the old tool result, and the provider cache is lost from there.
    expect(fake.requests[2]!.units[violations[0]!.at!]).toContain('"tool_result"')
  })

  it('an optimizer that would condense earlier turns is skipped on a provider with prompt cache', async () => {
    const router = routerWith('r-protected', ['claude-a'], {
      inhibitCacheRewrites: true,
      optimizers: { steps: [{ id: 'ccr', enabled: true, threshold: 1 }] },
    })
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a')
    await send(app, followUpRequest('claude-a'))
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS + 1)
    expect(JSON.stringify(fake.requests[TASK_STEPS]!.body)).not.toContain('[Condensed earlier context]')
    expect(prefixViolations(fake.requests)).toEqual([])
  })

  it('negative case: with nothing inhibited, an optimizer that condenses earlier turns is reported as a broken prefix', async () => {
    const router = routerWith('r-optimize', ['claude-a'], {
      optimizers: { steps: [{ id: 'ccr', enabled: true, threshold: 1 }] },
    })
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    // One turn is inside the window, so the tool loop goes through untouched.
    await runTask(app, 'claude-a')
    expect(prefixViolations(fake.requests)).toEqual([])
    // The next turn pushes the first one out of the window.
    await send(app, followUpRequest('claude-a'))
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS + 1)
    expect(JSON.stringify(fake.requests[TASK_STEPS]!.body)).toContain('[Condensed earlier context]')
    expect(prefixViolations(fake.requests)).toEqual([{ kind: 'prefix-rewritten', index: TASK_STEPS, at: expect.any(Number) }])
  })

  it('control of the follow-up turn: with every switch off the next turn keeps the prefix', async () => {
    const router = routerWith('r-followup', ['claude-a'])
    seed([anthropicModel('claude-a')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a')
    await send(app, followUpRequest('claude-a'))
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS + 1)
    expect(prefixViolations(fake.requests)).toEqual([])
  })
})
