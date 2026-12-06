import { describe, it, expect, beforeEach, vi } from 'vitest'
import { PASSTHROUGH_MODEL_ID, type ModelConfig, type OptimizerStep, type RouterConfig, type TraceEntry } from '@routerly/shared'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { OPTIMIZER_REGISTRY, PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { writeConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { optimizerCoreModule } from './core.js'
import { sessionDedupOptimizer } from './session-dedup/index.js'
import { rtkOptimizer } from './rtk/index.js'
import { requestHasPromptCache } from './prompt-cache.js'
import { holdSentPrefix, recordSentPrefix, recordSentPrefixOnAnswer, restoreSentPrefix, dropRestoredPrefix } from './cache-prefix.js'
import { mergeIntoSystemMessage } from '../reverse-proxy/injection.js'
import { resetSentPrefixStore, sentPrefixStats } from './sentPrefixStore.js'

const zero = { inputPerMillion: 1, outputPerMillion: 1 }
const MODELS = [
  { id: 'anthropic/y', name: 'y', provider: 'anthropic', cost: zero },
  { id: 'ollama/x', name: 'x', provider: 'ollama', cost: zero },
  { id: 'openai/cached', name: 'c', provider: 'openai', cost: { ...zero, cachePerMillion: 0.1 } },
] as ModelConfig[]

const router = (over: Partial<RouterConfig> = {}): RouterConfig =>
  ({ id: 'r', name: 'r', models: [{ modelId: 'anthropic/y' }], tokens: [], inhibitCacheRewrites: true, ...over }) as RouterConfig

beforeEach(async () => {
  resetSentPrefixStore()
  const { instances, connections } = splitModelsIntoInstancesConnections(MODELS)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [router({ id: 'child', models: [{ modelId: 'openai/cached' }] })])
})

describe('requestHasPromptCache', () => {
  it('lets the requested model decide when Routerly knows it', async () => {
    expect(await requestHasPromptCache(router(), undefined, 'ollama/x')).toBe(false)
    expect(await requestHasPromptCache(router({ models: [{ modelId: 'ollama/x' }] }), undefined, 'openai/cached')).toBe(true)
  })

  it('asks the candidates for a virtual or unknown name', async () => {
    expect(await requestHasPromptCache(router(), undefined, 'auto')).toBe(true)
    expect(await requestHasPromptCache(router({ models: [{ modelId: 'ollama/x' }] }), undefined, undefined)).toBe(false)
  })

  it('reaches the models of an orchestrator candidates and of the pass-through entry', async () => {
    const orch = router({ kind: 'orchestrator', models: [], candidates: [{ routerId: 'child' }] })
    expect(await requestHasPromptCache(orch, undefined, 'auto')).toBe(true)
    const pass = router({ kind: 'passthrough', models: [{ modelId: PASSTHROUGH_MODEL_ID }] })
    expect(await requestHasPromptCache(pass, undefined, 'unknown')).toBe(true)
  })
})

async function pipeline() {
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await optimizerCoreModule.register({ container, events: new EventBus() })
  container.resolve(OPTIMIZER_REGISTRY).register(sessionDedupOptimizer)
  container.resolve(OPTIMIZER_REGISTRY).register(rtkOptimizer)
  const procs = container.resolve(PROXY_PIPELINE)
  return {
    apply: procs.orderedFor('request.preprocess').find((p) => p.id === 'optimizer.apply')!,
    remember: procs.orderedFor('response.postprocess').find((p) => p.id === 'optimizer.remember')!,
  }
}

const STEPS: OptimizerStep[] = [{ id: 'rtk', enabled: true }, { id: 'session-dedup', enabled: true }, { id: 'ccr', enabled: false }]

function ctxFor(over: Partial<RouterConfig>, content = 'hello    there') {
  const entries: TraceEntry[] = []
  const request = { model: 'auto', messages: [{ role: 'user', content }, { role: 'assistant', content: 'ok' }, { role: 'user', content }] }
  const ctx = {
    protocol: 'openai', router: router({ optimizers: { steps: STEPS }, ...over }), routerId: 'r',
    original: request, request, log: { warn: vi.fn() }, reply: { statusCode: 200 },
    emit: (e: TraceEntry) => entries.push(e),
  } as unknown as ProxyContext
  const details = (message: string) => entries.filter((e) => e.message === message).map((e) => e.details as Record<string, unknown>)
  return { ctx, details }
}

describe('optimizer.apply and the prompt cache', () => {
  it('skips the steps that move the prefix and says why', async () => {
    const { apply } = await pipeline()
    const { ctx, details } = ctxFor({})
    await apply.run(ctx)
    expect(details('optimizer:cache')).toEqual([{ mode: 'protected', reusedMessages: 0, newMessages: 3 }])
    expect(details('optimizer:step').map((d) => [d.id, d.outcome, d.reason])).toEqual([
      ['rtk', 'applied', undefined],
      ['session-dedup', 'skipped', 'prompt-cache'],
      ['ccr', 'skipped', 'disabled'],
    ])
    expect(ctx.request).toBe(ctx.original)
  })

  it('has nothing to run on a request sent before, and replays it', async () => {
    const { apply, remember } = await pipeline()
    const first = ctxFor({})
    await apply.run(first.ctx)
    first.ctx.result = { kind: 'json', body: {} }
    await remember.run(first.ctx)
    const again = ctxFor({})
    await apply.run(again.ctx)
    expect(again.ctx.request.messages).toEqual(first.ctx.request.messages)
    expect(details0(again)).toEqual({ mode: 'protected', reusedMessages: 3, newMessages: 0 })
    expect(again.details('optimizer:step')[0]).toMatchObject({ id: 'rtk', outcome: 'skipped', reason: 'no-new-messages' })
  })

  it.each([
    ['absent (the default)', undefined],
    ['false', false],
  ])('with inhibitCacheRewrites %s runs everything and says the cache may be lost', async (_name, inhibitCacheRewrites) => {
    const { apply } = await pipeline()
    const { ctx, details } = ctxFor({ inhibitCacheRewrites } as Partial<RouterConfig>)
    await apply.run(ctx)
    expect(details('optimizer:cache')).toEqual([{ mode: 'rewrite' }])
    expect(details('optimizer:step')[0]).toMatchObject({ id: 'rtk', outcome: 'applied', cacheMayBeLost: true })
    expect(details('optimizer:step')[1]).toMatchObject({ id: 'session-dedup', outcome: 'unchanged' })
    expect(details('optimizer:step')[1]).not.toHaveProperty('cacheMayBeLost')
    expect(ctx.sentPrefix).toBeUndefined()
  })

  it('says nothing about a cache when no candidate has one, or no step is enabled', async () => {
    const { apply } = await pipeline()
    const plain = ctxFor({ models: [{ modelId: 'ollama/x' }] })
    await apply.run(plain.ctx)
    expect(plain.details('optimizer:cache')).toEqual([])
    const off = ctxFor({ optimizers: { steps: [{ id: 'rtk', enabled: false }] } })
    await apply.run(off.ctx)
    expect(off.details('optimizer:cache')).toEqual([])
    expect(off.ctx.sentPrefix).toBeUndefined()
  })
})

const details0 = (c: ReturnType<typeof ctxFor>) => c.details('optimizer:cache')[0]

describe('recording what was sent', () => {
  function held(over: Partial<ProxyContext> = {}, messages = [{ role: 'user', content: 'q' }]) {
    const request = { model: 'm', messages }
    const ctx = { protocol: 'openai', router: router(), request, log: { warn: vi.fn() }, reply: { statusCode: 200 }, ...over } as unknown as ProxyContext
    holdSentPrefix(ctx)!.release()
    return ctx
  }

  it.each([
    ['no result', undefined, 200, 0],
    ['block', { kind: 'block' }, 200, 0],
    ['failed json', { kind: 'json', status: 422 }, 200, 0],
    ['refused pass-through', { kind: 'passthrough' }, 400, 0],
    ['pass-through', { kind: 'passthrough' }, 200, 1],
    ['stream', { kind: 'stream' }, 200, 1],
  ])('%s', (_name, result, statusCode, entries) => {
    const ctx = held()
    ctx.result = result as never
    ;(ctx.reply as unknown as { statusCode: number }).statusCode = statusCode
    recordSentPrefixOnAnswer(ctx)
    expect(sentPrefixStats().entries).toBe(entries)
  })

  it.each([
    ['appended to a string system message', [{ role: 'system', content: 'sys' }], [{ role: 'system', content: 'sys\n\nSTEER' }]],
    ['pushed as a block', [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }], [{ role: 'system', content: [{ type: 'text', text: 'sys' }, { type: 'text', text: 'STEER' }] }]],
    ['added as a new system message', [], [{ role: 'system', content: 'STEER' }]],
  ])('leaves out steering text %s', (_name, system, injected) => {
    const user = { role: 'user', content: 'q' }
    const original = [...system, user]
    const ctx = held({ requestInjection: 'STEER', requestInjectionApplied: true } as Partial<ProxyContext>, original as never)
    ctx.request.messages = [...injected, user] as never
    ctx.result = { kind: 'json', body: {} }
    recordSentPrefixOnAnswer(ctx)
    const next = { ...ctx, request: { model: 'm', messages: structuredClone(original) } } as unknown as ProxyContext
    holdSentPrefix(next)!.release()
    expect(next.request.messages).toEqual(original)
    // everything went out as received once the steering text is out: nothing extra is held
    expect(sentPrefixStats().chars).toBe(0)
  })
})

describe('replaying the prefix for the compactor (ROUT-1069)', () => {
  type M = { role: string; content: unknown }
  const turn1: M[] = [{ role: 'user', content: 'first question' }]
  const turn2: M[] = [...turn1, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'second' }]

  /** A context as the compactor sees it: the steering text already merged. */
  function at(protocol: 'openai' | 'anthropic', messages: M[], system?: unknown) {
    const request: { model: string; messages: M[]; system?: unknown } = { model: 'm', messages: structuredClone(messages), ...(system !== undefined ? { system } : {}) }
    if (protocol === 'openai') mergeIntoSystemMessage(request.messages, 'STEER')
    else request.system = system === undefined ? 'STEER' : `${system as string}\n\nSTEER`
    return { protocol, router: router(), request, requestInjection: 'STEER', requestInjectionApplied: true, log: { warn: vi.fn() } } as unknown as ProxyContext
  }

  it.each([['openai', undefined], ['openai', 'sys'], ['anthropic', undefined], ['anthropic', 'sys']] as const)(
    'a compacted first message stays on the next turn, with the steering text once (%s, client system %s)',
    (protocol, system) => {
      const own = (messages: M[]): M[] => (protocol === 'openai' && system ? [{ role: 'system', content: system }, ...messages] : messages)
      const clientSystem = protocol === 'anthropic' ? system : undefined
      const first = at(protocol, own(turn1), clientSystem)
      expect(restoreSentPrefix(first)).toBe(0)
      const messages = first.request.messages as unknown as M[]
      messages[messages.length - 1] = { role: 'user', content: 'COMPACTED' }
      recordSentPrefix(first)

      const next = at(protocol, own(turn2), clientSystem)
      expect(restoreSentPrefix(next)).toBe(own(turn1).length)
      const replayed = JSON.stringify(next.request)
      expect(replayed).toContain('COMPACTED')
      expect(replayed).not.toContain('first question')
      expect(replayed.match(/STEER/g)).toHaveLength(1)
      expect(next.compactorSnapshot).toBeDefined()
    },
  )

  it('leaves the request alone when nothing was rewritten', () => {
    const first = at('openai', turn1)
    restoreSentPrefix(first)
    recordSentPrefix(first)
    const next = at('openai', turn2)
    const messages = next.request.messages
    expect(restoreSentPrefix(next)).toBe(1)
    expect(next.request.messages).toBe(messages)
    expect(next.compactorSnapshot).toBeUndefined()
  })

  it('does nothing when the optimizers already hold the prefix, and only forgets its own note', () => {
    const ctx = { protocol: 'openai', router: router(), request: { model: 'm', messages: structuredClone(turn1) }, log: { warn: vi.fn() } } as unknown as ProxyContext
    holdSentPrefix(ctx)!.release()
    expect(restoreSentPrefix(ctx)).toBeUndefined()
    dropRestoredPrefix(ctx)
    expect(ctx.sentPrefix?.['r']).toBeDefined()
    delete ctx.sentPrefix
    restoreSentPrefix(ctx)
    dropRestoredPrefix(ctx)
    expect(ctx.sentPrefix?.['r']).toBeUndefined()
  })

  it('a fallback without prompt cache that compacted does not replace what the cached provider holds', () => {
    const ctx = { protocol: 'openai', router: router(), request: { model: 'm', messages: structuredClone(turn1) }, log: { warn: vi.fn() } } as unknown as ProxyContext
    holdSentPrefix(ctx)!.release()
    ctx.compactor = { steps: [{ id: 'truncate-oldest', outcome: 'applied' }] } as never
    recordSentPrefix(ctx)
    expect(sentPrefixStats().entries).toBe(0)
    ctx.compactor = { promptCache: 'protected', steps: [{ id: 'truncate-oldest', outcome: 'applied' }] } as never
    recordSentPrefix(ctx)
    expect(sentPrefixStats().entries).toBe(1)
  })
})
