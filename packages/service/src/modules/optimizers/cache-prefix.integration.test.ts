// ROUT-1068: the real server, real optimizers and lanes, a local upstream. What is asserted is the
// body the provider receives, turn after turn.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { CompactorConfig, Message, ModelConfig, OptimizerStep, RouterConfig, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { resetSentPrefixStore, sentPrefixStats, stripCacheControl } from './sentPrefixStore.js'
import { estimateInputTokens } from '../routing/request-content.js'
import { readUsageRecords } from '../usage/usageStore.js'
import { getProxyPipeline } from '../reverse-proxy/run.js'

vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))

interface Body {
  model: string
  messages: Message[]
  system?: unknown
}

let upstream: Server
let app: Awaited<ReturnType<typeof buildServer>>
let seen: Body[] = []
let upstreamStatus = 200
let slowPostprocess = false
const lagging: Promise<void>[] = []

const anthropicJson = JSON.stringify({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'y', content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 },
})
const anthropicSse = [
  ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'y', content: [], usage: { input_tokens: 3, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([ev, data]) => `event: ${ev as string}\ndata: ${JSON.stringify(data)}\n\n`).join('')
const openaiJson = JSON.stringify({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'x',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
})

const openaiSse = `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\ndata: [DONE]\n\n`

const STEPS: OptimizerStep[] = [
  { id: 'caveman', enabled: true },
  { id: 'rtk', enabled: true },
  { id: 'ccr', enabled: true, threshold: 2 },
  { id: 'session-dedup', enabled: true },
]

const token = (id: string) => ({ id: `tok-${id}`, token: `sk-rt-${id}`, tokenSnippet: 'sk-rt-', createdAt: new Date().toISOString() })
const router = (id: string, modelId: string, extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id, name: id, models: [{ modelId }], tokens: [token(id)], members: [], policies: [],
  optimizersEnabled: true, optimizers: { steps: STEPS }, inhibitCacheRewrites: true, ...extra,
} as RouterConfig)

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Body & { stream?: boolean }
      seen.push(body)
      if (upstreamStatus !== 200) {
        res.writeHead(upstreamStatus, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'nope' } }))
        return
      }
      const anthropic = (req.url ?? '').includes('/messages')
      res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' })
      res.end(anthropic ? (body.stream ? anthropicSse : anthropicJson) : (body.stream ? openaiSse : openaiJson))
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  await initConfigDirs()
  const zero = { inputPerMillion: 0, outputPerMillion: 0 }
  // Windows sized on the test conversation: ten turns fill 85% of `roomy`; turn six is over 90% of `tight`.
  const size = (turns: number): number => estimateInputTokens({ messages: conversation(turns) })
  const roomy = Math.ceil(size(10) / 0.85)
  const tight = Math.floor(size(6) / 0.93)
  const sized = (provider: 'anthropic' | 'ollama', name: string, contextWindow: number): ModelConfig =>
    ({ id: `${provider}/${name}`, name, provider, endpoint: provider === 'anthropic' ? base : `${base}/v1`, apiKey: 'k', cost: zero, contextWindow }) as ModelConfig
  const models: ModelConfig[] = [
    sized('anthropic', 'roomy', roomy), sized('anthropic', 'tight', tight), sized('ollama', 'roomy', roomy), sized('ollama', 'tight', tight),
    { id: 'anthropic/y', name: 'y', provider: 'anthropic', endpoint: base, apiKey: 'k', cost: zero, contextWindow: 200000 } as ModelConfig,
    { id: 'ollama/x', name: 'x', provider: 'ollama', endpoint: `${base}/v1`, cost: zero, contextWindow: 200000 } as ModelConfig,
  ]
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
  await writeConfig('routers', [
    router('cached', 'anthropic/y'),
    router('plain', 'ollama/x'),
    router('rewriting', 'anthropic/y', { inhibitCacheRewrites: undefined } as unknown as Partial<RouterConfig>),
    router('steered', 'ollama/x', {
      securityEnabled: true,
      models: [{ modelId: 'anthropic/y' }],
      guardrails: { rules: [{ type: 'topic', enabled: true, inject: true, target: 'request', config: { allowedTopics: 'INVENTORY-ONLY' } }] },
    } as Partial<RouterConfig>),
    router('child', 'anthropic/y'),
    router('orch', 'unused', { kind: 'orchestrator', models: [], candidates: [{ routerId: 'child' }] }),
    compacting('always-cached', 'anthropic/roomy', 10),
    compacting('always-cached-optimized', 'anthropic/roomy', 10, { optimizersEnabled: true, optimizers: { steps: STEPS } }),
    compacting('near-limit', 'anthropic/tight', 40, {}, TRIM),
    compacting('near-limit-optimized', 'anthropic/tight', 40, { optimizersEnabled: true, optimizers: { steps: [{ id: 'rtk', enabled: true }] } }, TRIM),
    compacting('near-limit-steered', 'anthropic/tight', 40, {
      securityEnabled: true,
      guardrails: { rules: [{ type: 'topic', enabled: true, inject: true, target: 'request', config: { allowedTopics: 'INVENTORY-ONLY' } }] },
    } as Partial<RouterConfig>, TRIM),
    compacting('compact-plain', 'ollama/roomy', 10),
    compacting('compact-rewriting', 'anthropic/roomy', 10, { inhibitCacheRewrites: undefined } as unknown as Partial<RouterConfig>),
  ])
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal' })
  app = await buildServer()
  await app.ready()
  // A response.postprocess slower than the client, ahead of the remember step: on demand only.
  getProxyPipeline().contribute({
    id: 'test.slow-postprocess', phase: 'response.postprocess', weight: -150,
    run: async () => {
      if (!slowPostprocess) return
      const done = new Promise<void>((r) => setTimeout(r, 300))
      lagging.push(done)
      await done
    },
  })
})

afterAll(async () => {
  await app.close()
  upstream.close()
})

beforeEach(() => {
  seen = []
  upstreamStatus = 200
  resetSentPrefixStore()
})

const ALWAYS: CompactorConfig['policies'] = [
  { id: 'condense', enabled: true, keep: 1 },
  { id: 'clear-tool-results', enabled: true, keep: 1 },
  { id: 'truncate-oldest', enabled: true },
]
/** Frees real room when it runs, so one compaction is enough for the next turns. */
const TRIM: CompactorConfig['policies'] = [{ id: 'truncate-oldest', enabled: true }]
const compacting = (id: string, modelId: string, targetPercent: number, extra: Partial<RouterConfig> = {}, policies = ALWAYS): RouterConfig =>
  router(id, modelId, {
    optimizersEnabled: false, optimizers: { steps: [] },
    // allowedClasses: the routers are written before the first boot, whose migration (ROUT-866) would switch the lossy policy off
    compactor: { enabled: true, mode: 'always', targetPercent, policies, allowedClasses: ['lossless', 'recoverable', 'lossy'] } as CompactorConfig,
    ...extra,
  })

/**
 * The completion record of the n-th call of a router, once its trace is closed. Records are picked in
 * call order (timestamp), not in read order: a call whose record is still held is listed after a
 * later one already written.
 */
async function recordOf(routerId: string, n: number): Promise<UsageRecord> {
  return vi.waitFor(async () => {
    const own = (await readUsageRecords())
      .filter((r) => r.routerId === routerId && (r.callType ?? 'completion') === 'completion')
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    expect(own.length).toBeGreaterThanOrEqual(n)
    expect(own[n - 1]!.trace!.some((e) => e.message === 'trace:recap')).toBe(true)
    return own[n - 1]!
  })
}
const checkOf = (r: UsageRecord): Record<string, unknown> =>
  r.trace!.filter((e) => e.message === 'compactor:check').at(-1)!.details as Record<string, unknown>

const FILLER = 'Could you please just have a look at the thing   that is in the report and tell me what it really means for the team? ' +
  'Inventory ledger warehouse shipment invoice supplier contract renewal forecast budget margin revenue quarter region headcount roadmap milestone backlog incident latency throughput capacity.'

/**
 * The conversation a client holds after `turns` user messages. The assistant answer is always the same,
 * so session-dedup has repeats to drop, and the history is longer than ccr's window from the third turn.
 */
function conversation(turns: number): Message[] {
  const out: Message[] = []
  for (let i = 1; i <= turns; i++) {
    out.push({ role: 'user', content: `Turn ${i}. ${FILLER} ${'Please describe the details of the item again. '.repeat(i)}` })
    if (i < turns) out.push({ role: 'assistant', content: 'Sure, I have done the thing   that you asked for and it is all in the report.' })
  }
  return out
}

async function call(routerId: string, messages: unknown[], opts: { lane?: 'anthropic' | 'openai'; stream?: boolean; system?: unknown; status?: number } = {}): Promise<Body> {
  const before = seen.length
  const anthropic = (opts.lane ?? 'anthropic') === 'anthropic'
  const res = await app.inject({
    method: 'POST',
    url: anthropic ? '/v1/messages' : '/v1/chat/completions',
    headers: { 'content-type': 'application/json', authorization: `Bearer sk-rt-${routerId}`, 'anthropic-version': '2023-06-01' },
    payload: {
      model: 'virtual-model', max_tokens: 64, messages, stream: opts.stream === true,
      ...(opts.system !== undefined ? { system: opts.system } : {}),
    },
  })
  expect(res.statusCode, res.body).toBe(opts.status ?? 200)
  expect(seen.length).toBeGreaterThan(before)
  return seen[seen.length - 1]!
}

const text = (body: Body): string => JSON.stringify(body.messages)

/** True when `next` starts with every message of `previous`, byte for byte. */
function extendsByteForByte(next: Body, previous: Body): boolean {
  return JSON.stringify(next.messages.slice(0, previous.messages.length)) === JSON.stringify(previous.messages)
}

describe('prompt cache: the prefix already sent goes out unchanged (ROUT-1068)', () => {
  it.each([[false], [true]])('AC1: ten turns on an Anthropic model, every body extends the previous one (stream=%s)', async (stream) => {
    let previous: Body | undefined
    for (let turn = 1; turn <= 10; turn++) {
      const original = conversation(turn)
      const body = await call('cached', original, { stream, system: 'You are the assistant.' })
      expect(body.messages).toHaveLength(original.length)
      expect(text(body)).not.toContain('[Condensed earlier context]')
      // caveman and rtk did work, on the new messages
      const last = body.messages[body.messages.length - 1]!.content as string
      expect(last).not.toContain('   ')
      expect(last.length).toBeLessThan((original[original.length - 1]!.content as string).length)
      if (previous) {
        expect(extendsByteForByte(body, previous), `turn ${turn}`).toBe(true)
        expect(body.system).toEqual(previous.system)
      }
      previous = body
    }
  })

  it('AC1: cache markers follow the client and never pile up', async () => {
    const marked = (turns: number): unknown[] =>
      conversation(turns).map((m, i, all) => ({
        role: m.role,
        content: [{ type: 'text', text: m.content, ...(i >= all.length - 2 ? { cache_control: { type: 'ephemeral' } } : {}) }],
      }))
    let previous: Body | undefined
    for (let turn = 1; turn <= 6; turn++) {
      const body = await call('cached', marked(turn))
      expect((text(body).match(/cache_control/g) ?? []).length).toBe(Math.min(2, turn * 2 - 1))
      expect(JSON.stringify(body.messages.at(-1))).toContain('cache_control')
      if (previous) {
        const bare = (b: Body, n: number) => JSON.stringify(b.messages.slice(0, n), (k, v: unknown) => (k === 'cache_control' ? undefined : v))
        expect(bare(body, previous.messages.length), `turn ${turn}`).toBe(bare(previous, previous.messages.length))
      }
      previous = body
    }
  })

  it('AC1: the OpenAI lane keeps the prefix too, byte for byte apart from the moving cache marker', async () => {
    let previous: Body | undefined
    const bare = (b: Body, n: number) => JSON.stringify(stripCacheControl(b.messages.slice(0, n)))
    for (let turn = 1; turn <= 5; turn++) {
      const body = await call('cached', [{ role: 'system', content: 'You are the assistant.' }, ...conversation(turn)], { lane: 'openai' })
      expect(text(body)).not.toContain('[Condensed earlier context]')
      if (previous) expect(bare(body, previous.messages.length)).toBe(bare(previous, previous.messages.length))
      previous = body
    }
  })

  it('guardrail steering text is merged once per request, never replayed on top of itself', async () => {
    let previous: Body | undefined
    for (let turn = 1; turn <= 4; turn++) {
      const body = await call('steered', [{ role: 'system', content: 'You are the assistant.' }, ...conversation(turn)], { lane: 'openai' })
      expect(JSON.stringify(body).match(/INVENTORY-ONLY/g)).toHaveLength(1)
      if (previous) expect(body.system).toEqual(previous.system)
      previous = body
      await vi.waitFor(() => expect(sentPrefixStats().entries).toBe(1))
    }
  })

  it('AC2: without prompt cache the optimizers work on the whole request, as before', async () => {
    let body!: Body
    for (let turn = 1; turn <= 5; turn++) body = await call('plain', conversation(turn), { lane: 'openai' })
    expect(text(body)).toContain('[Condensed earlier context]')
    expect(body.messages.length).toBeLessThan(conversation(5).length)
    expect(sentPrefixStats().entries).toBe(0)
    // same output with or without history: nothing is replayed
    resetSentPrefixStore()
    expect(text(await call('plain', conversation(5), { lane: 'openai' }))).toBe(text(body))
  })

  it.each([['cached'], ['plain']])('AC3: the same request twice gives the same output (%s)', async (id) => {
    const lane = id === 'plain' ? 'openai' : 'anthropic'
    await call(id, conversation(3), { lane })
    const first = await call(id, conversation(4), { lane })
    const second = await call(id, conversation(4), { lane })
    expect(text(second)).toBe(text(first))
  })

  it('AC4: with nothing inhibited (the default) the optimizers work on the whole request', async () => {
    let body!: Body
    for (let turn = 1; turn <= 5; turn++) body = await call('rewriting', conversation(turn))
    expect(text(body)).toContain('[Condensed earlier context]')
    expect(sentPrefixStats().entries).toBe(0)
  })

  it('AC5: after a restart nothing breaks, no ccr or session-dedup on cache, and the next turn is stable again', async () => {
    for (let turn = 1; turn <= 4; turn++) await call('cached', conversation(turn))
    resetSentPrefixStore()
    const afterRestart = await call('cached', conversation(5))
    expect(afterRestart.messages).toHaveLength(conversation(5).length)
    expect(text(afterRestart)).not.toContain('[Condensed earlier context]')
    expect(extendsByteForByte(await call('cached', conversation(6)), afterRestart)).toBe(true)
  })

  it('a conversation edited by the client is replayed only up to the edit', async () => {
    const first = await call('cached', conversation(3))
    const edited = conversation(4)
    edited[2] = { role: 'user', content: `An edited question. ${FILLER}` }
    const body = await call('cached', edited)
    expect(JSON.stringify(body.messages.slice(0, 2))).toBe(JSON.stringify(first.messages.slice(0, 2)))
    expect(body.messages[2]!.content).toContain('edited question')
    expect(body.messages).toHaveLength(edited.length)
  })

  it('a refused request is not remembered', async () => {
    upstreamStatus = 400
    await call('cached', conversation(2), { status: 400 })
    expect(sentPrefixStats().entries).toBe(0)
    upstreamStatus = 200
    await call('cached', conversation(2))
    // the verbatim forward closes the response a moment before the pipeline records it
    await vi.waitFor(() => expect(sentPrefixStats().entries).toBe(1))
  })

  it('through an orchestrator the candidate keeps the prefix', async () => {
    let previous: Body | undefined
    for (let turn = 1; turn <= 5; turn++) {
      const body = await call('orch', conversation(turn))
      expect(text(body)).not.toContain('[Condensed earlier context]')
      if (previous) expect(extendsByteForByte(body, previous), `turn ${turn}`).toBe(true)
      previous = body
    }
    // one entry for the orchestrator (which runs the same steps) and one for the candidate
    await vi.waitFor(() => expect(sentPrefixStats().entries).toBe(2))
  })

  it('a short new message in another language is not stripped as English', async () => {
    const italian = (turns: number): Message[] => {
      const out: Message[] = []
      for (let i = 1; i <= turns; i++) {
        out.push({ role: 'user', content: i === 1
          ? 'Vorrei sapere quali sono le condizioni del contratto di locazione della nostra sede principale e quando scade il rinnovo previsto dal proprietario dello stabile.'
          : 'ora dimmi a me i costi in chiaro' })
        if (i < turns) out.push({ role: 'assistant', content: 'Il contratto scade tra due anni e il canone resta invariato fino al rinnovo successivo.' })
      }
      return out
    }
    await call('cached', italian(1))
    expect((await call('cached', italian(2))).messages.at(-1)!.content).toBe('ora dimmi a me i costi in chiaro')
  })
})

describe('prompt cache: the compactor waits for the context limit (ROUT-1069)', () => {
  it.each([['always-cached'], ['always-cached-optimized']])('AC1: mode always under 90%% of the window never compacts, every body extends the previous one (%s)', async (id) => {
    let previous: Body | undefined
    for (let turn = 1; turn <= 10; turn++) {
      const body = await call(id, conversation(turn))
      expect(body.messages).toHaveLength(conversation(turn).length)
      if (previous) expect(extendsByteForByte(body, previous), `turn ${turn}`).toBe(true)
      previous = body
      const record = await recordOf(id, turn)
      expect(record.compactor).toBeUndefined()
      expect(record.trace!.some((e) => e.message === 'compactor:step')).toBe(false)
      expect(checkOf(record)).toMatchObject({ outcome: 'fits', promptCache: 'protected' })
      expect(checkOf(record)).not.toHaveProperty('cacheRewrite')
    }
    // turn ten is over the target and under the cache trigger: only the cache protection holds it back
    const last = checkOf(await recordOf(id, 10))
    expect(last.estimatedTokens as number).toBeGreaterThan(last.target as number)
    expect(last.estimatedTokens as number).toBeLessThanOrEqual(last.triggerTokens as number)
  })

  it.each([
    ['near-limit', 'anthropic'], ['near-limit-optimized', 'anthropic'], ['near-limit-steered', 'openai'],
  ] as const)('AC2: one compaction near the limit, recorded as a cache rewrite, then the compacted prefix goes out unchanged (%s)', async (id, lane) => {
    const bodies: Body[] = []
    const records: UsageRecord[] = []
    let rewriteAt = 0
    for (let turn = 1; turn <= 10 && !(rewriteAt && turn > rewriteAt + 2); turn++) {
      bodies.push(await call(id, conversation(turn), { lane }))
      records.push(await recordOf(id, turn))
      if (!rewriteAt && records.at(-1)!.compactor) rewriteAt = turn
      // No wait: this turn's prefix is remembered before its answer reaches the client, so a client
      // that sends the next turn at once never finds the turn before (ROUT-1069, test return 1).
      expect(sentPrefixStats()).toMatchObject({ entries: 1, messages: conversation(turn).length })
    }
    expect(rewriteAt).toBeGreaterThan(2)
    expect(records.filter((r) => r.compactor)).toHaveLength(1)
    const compacted = records[rewriteAt - 1]!
    expect(compacted.compactor).toMatchObject({ outcome: 'compacted', cacheRewrite: true, promptCache: 'protected' })
    expect(checkOf(compacted)).toMatchObject({ outcome: 'compacted', cacheRewrite: true, promptCache: 'protected' })
    expect(compacted.trace!.find((e) => e.message === 'trace:recap')!.details).toMatchObject({ compactor: { cacheRewrite: true } })

    const at = bodies[rewriteAt - 1]!
    expect(at.messages.length).toBeLessThan(conversation(rewriteAt).length)
    const wire = (b: Body): string => JSON.stringify(stripCacheControl(b.messages))
    const extends_ = (next: Body, previous: Body): boolean =>
      JSON.stringify(stripCacheControl(next.messages.slice(0, previous.messages.length))) === wire(previous)
    expect(extends_(at, bodies[rewriteAt - 2]!)).toBe(false)
    for (let i = 1; i < rewriteAt - 1; i++) expect(extends_(bodies[i]!, bodies[i - 1]!), `turn ${i + 1}`).toBe(true)
    for (let i = rewriteAt; i < bodies.length; i++) {
      expect(extends_(bodies[i]!, bodies[i - 1]!), `turn ${i + 1}`).toBe(true)
      expect(bodies[i]!.messages.length).toBeLessThan(conversation(i + 1).length)
      // with optimizer steps it is their stage that replays the prefix; without, the compactor does
      if (id !== 'near-limit-optimized') expect(checkOf(records[i]!).reusedMessages).toBeGreaterThan(0)
    }
    if (id === 'near-limit-steered') {
      for (const body of bodies) expect(JSON.stringify(body).match(/INVENTORY-ONLY/g)).toHaveLength(1)
      expect(bodies.at(-1)!.system).toEqual(bodies[0]!.system)
    }
  })

  it.each([['near-limit'], ['near-limit-optimized']])('the turn is remembered before its answer reaches the client, even when response.postprocess lags (%s)', async (id) => {
    slowPostprocess = true
    try {
      let previous: Body | undefined
      for (let turn = 1; turn <= 4; turn++) {
        const body = await call(id, conversation(turn))
        // the client already has the answer while the postprocess of this turn is still waiting
        expect(sentPrefixStats()).toMatchObject({ entries: 1, messages: conversation(turn).length })
        if (previous) expect(extendsByteForByte(body, previous), `turn ${turn}`).toBe(true)
        previous = body
      }
    } finally {
      slowPostprocess = false
      await Promise.all(lagging.splice(0))
    }
  })

  it('AC2: after a restart the history is compacted once more and is stable again', async () => {
    resetSentPrefixStore()
    const first = await call('near-limit', conversation(7))
    await vi.waitFor(() => expect(sentPrefixStats().entries).toBe(1))
    expect(first.messages.length).toBeLessThan(conversation(7).length)
    expect(extendsByteForByte(await call('near-limit', conversation(8)), first)).toBe(true)
  })

  it('AC3: without prompt cache mode always compacts at every turn, with nothing recorded about caching', async () => {
    let body!: Body
    for (let turn = 1; turn <= 5; turn++) body = await call('compact-plain', conversation(turn), { lane: 'openai' })
    expect(body.messages.length).toBeLessThan(conversation(5).length)
    expect(sentPrefixStats().entries).toBe(0)
    const record = await recordOf('compact-plain', 5)
    expect(record.compactor).toBeDefined()
    expect(record.compactor).not.toHaveProperty('cacheRewrite')
    expect(record.compactor).not.toHaveProperty('promptCache')
    expect(checkOf(record)).not.toHaveProperty('promptCache')
    expect(checkOf(record)).not.toHaveProperty('triggerTokens')
  })

  it('AC4: with nothing inhibited (the default) mode always compacts at every turn, and each is a cache rewrite', async () => {
    let body!: Body
    for (let turn = 1; turn <= 5; turn++) body = await call('compact-rewriting', conversation(turn))
    expect(body.messages.length).toBeLessThan(conversation(5).length)
    expect(sentPrefixStats().entries).toBe(0)
    const record = await recordOf('compact-rewriting', 5)
    expect(record.compactor).toMatchObject({ cacheRewrite: true, promptCache: 'rewrite' })
    expect(checkOf(record)).not.toHaveProperty('triggerTokens')
  })
})
