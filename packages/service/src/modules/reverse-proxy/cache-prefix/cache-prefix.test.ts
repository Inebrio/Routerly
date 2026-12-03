import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import Fastify from 'fastify'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../../core/index.js'
import { PROXY_PIPELINE } from '../../../core/tokens.js'
import { routingModule } from '../../routing/index.js'
import { optimizerCoreModule } from '../../optimizers/core.js'
import { sessionDedupModule } from '../../optimizers/session-dedup/index.js'
import { compactorModule } from '../../compactor/index.js'
import { anthropicTransportProcessors } from '../lanes/anthropic.js'
import { setProxyPipeline } from '../run.js'
import type { ProxyContext } from '../context.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { anthropicRoutes } from '../../api-reverse-proxy/anthropic.js'
import { taskRequest, TASK_STEPS } from './fixture.js'
import { FakeAnthropic, CACHE_TTL_MS, prefixViolations } from './fake-anthropic.js'

// Regression of the cache prefix. The real pipeline runs (routing, optimizers, compactor and the
// Anthropic lane) behind the real POST /v1/messages route. The only stub is `fetch`, the last call
// before the provider: a fake Anthropic that simulates the prompt cache and records the bytes sent.
// Auth is replaced by the router that the route receives (auth has its own tests).

function anthropicModel(id: string): ModelConfig {
  return {
    id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com', apiKey: 'sk-ant-test-not-real',
    cost: { inputPerMillion: 1, outputPerMillion: 5 }, contextWindow: 200_000,
  }
}

function routerWith(id: string, modelIds: string[], extra: Partial<RouterConfig> = {}): RouterConfig {
  return { id, name: id, tokens: [], members: [], models: modelIds.map((modelId) => ({ modelId })), ...extra } as RouterConfig
}

// The config files are written directly, not through writeConfig: writeConfig on a file that does
// not exist yet re-enters the headroom listener and never returns (see QUALITY-DEBT, ROUT-1072).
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
  await sessionDedupModule.register({ container, events })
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

/** Sends the whole task through /v1/messages and returns the bodies the client sent. */
async function runTask(app: Awaited<ReturnType<typeof appFor>>, model: string, opts: RunOptions = {}): Promise<Record<string, unknown>[]> {
  const sent: Record<string, unknown>[] = []
  for (let step = 0; step < TASK_STEPS; step++) {
    opts.beforeStep?.(step)
    const body = taskRequest(model, step)
    sent.push(body)
    const res = await app.inject({
      method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body),
    })
    expect(res.statusCode, res.body).toBe(200)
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

  it('keepModelInToolLoop on, two models: the task keeps the model of its first request', async () => {
    const router = routerWith('r-keep', ['claude-a', 'claude-b'], { keepModelInToolLoop: true })
    seed([anthropicModel('claude-a'), anthropicModel('claude-b')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a')
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    expect(new Set(fake.requests.map((r) => r.model)).size).toBe(1)
    expect(prefixViolations(fake.requests)).toEqual([])
  })

  it('keepModelInToolLoop off, two models: the prefix is still never rewritten by Routerly', async () => {
    const router = routerWith('r-nokeep', ['claude-a', 'claude-b'], { keepModelInToolLoop: false })
    seed([anthropicModel('claude-a'), anthropicModel('claude-b')], router)
    const app = await appFor(router)

    await runTask(app, 'claude-a')
    await app.close()

    expect(fake.requests).toHaveLength(TASK_STEPS)
    // Switching model is allowed without keepModelInToolLoop, so only the rewrite is checked here.
    expect(prefixViolations(fake.requests).filter((v) => v.kind === 'prefix-rewritten')).toEqual([])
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
  // Negative controls of the check itself, without the pipeline: the check must report what a
  // rewrite of the history or a switch of model does inside one task, or it guards nothing.
  it('negative control: a history rewritten between two requests of a task is reported as a broken prefix', async () => {
    await fake.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify(taskRequest('claude-a', 1)) })
    const rewritten = taskRequest('claude-a', 2)
    // What a history-rewriting policy does to the old tool result (clear-tool-results): the content is replaced.
    const oldToolResult = (rewritten.messages as Array<{ content: Array<{ type: string; content?: string }> }>)[2]!.content[0]!
    oldToolResult.content = '[tool result cleared]'
    await fake.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify(rewritten) })

    const violations = prefixViolations(fake.requests)
    expect(violations.map((v) => v.kind)).toEqual(['prefix-rewritten'])
    expect(violations[0]!.at).toBeDefined()
  })

  it('negative control: a model switch inside one task is reported', async () => {
    await fake.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify(taskRequest('claude-a', 0)) })
    await fake.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify(taskRequest('claude-b', 1)) })

    expect(prefixViolations(fake.requests).map((v) => v.kind)).toEqual(['model-switch'])
  })
})
