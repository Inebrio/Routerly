// ROUT-1068: the real server, real optimizers and lanes, a local upstream. What is asserted is the
// body the provider receives, turn after turn.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Message, ModelConfig, OptimizerStep, RouterConfig } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { resetSentPrefixStore, sentPrefixStats, stripCacheControl } from './sentPrefixStore.js'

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
      res.end(anthropic ? (body.stream ? anthropicSse : anthropicJson) : openaiJson)
    })
  })
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  await initConfigDirs()
  const zero = { inputPerMillion: 0, outputPerMillion: 0 }
  const models: ModelConfig[] = [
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
  ])
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal' })
  app = await buildServer()
  await app.ready()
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
