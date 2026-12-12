import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_PATHS } from '../../lib/paths.js'
import type { ModelConfig } from '@routerly/shared'
import {
  beginConversationTurn,
  settleConversationTurn,
  cacheSwitchOf,
  requestCacheTtlMs,
  resetConversationCache,
  CACHE_TTL_DEFAULT_MS,
  CACHE_TTL_ONE_HOUR_MS,
  conversationCacheWritten,
} from './conversationCache.js'

const T0 = 1_700_000_000_000
const MIN = 60_000

function model(id: string, cost?: ModelConfig['cost']): ModelConfig {
  return { id, ...(cost ? { cost } : {}) } as unknown as ModelConfig
}

/** A /v1/chat/completions-style request with the given user inputs and assistant answers between them. */
function chat(...userTexts: string[]) {
  const messages: { role: string; content: unknown }[] = []
  userTexts.forEach((t, i) => {
    messages.push({ role: 'user', content: t })
    if (i < userTexts.length - 1) messages.push({ role: 'assistant', content: `answer ${i}` })
  })
  return { messages }
}

/** Runs one answered call through the same steps the usage tracker runs. */
function answer(
  routerId: string,
  request: ReturnType<typeof chat>,
  m: ModelConfig,
  usage: { input: number; cached?: number; created?: number },
  opts: { conversationId?: string; compacted?: boolean; now: number },
) {
  const turn = beginConversationTurn(routerId, 'tok', opts.conversationId, request, opts.now)!
  const sw = opts.compacted ? undefined : cacheSwitchOf(turn, {
    model: m,
    inputTokens: usage.input,
    cachedInputTokens: usage.cached ?? 0,
    cacheCreationInputTokens: usage.created ?? 0,
    tokensUnknown: false,
    at: new Date(),
  })
  settleConversationTurn(turn, {
    model: m.id,
    cacheTokens: (usage.cached ?? 0) + (usage.created ?? 0),
    compacted: opts.compacted === true,
  }, opts.now)
  return { turn, sw }
}

describe('conversation cache (ROUT-1108)', () => {
  beforeEach(() => resetConversationCache())

  it('flags the call that moves a conversation to another model within the TTL (AC1)', () => {
    const first = answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    expect(first.sw).toBeUndefined()

    const second = answer('r1', chat('hello', 'and more'), model('b'), { input: 5200, cached: 0, created: 0 }, { now: T0 + MIN })
    expect(second.sw).toEqual({ fromModel: 'a', contextTokens: 4000, rewrittenTokens: 4000, cost: null, reason: 'model_change' })
  })

  it('does not flag the same model, a new conversation, a compacted history, or an expired cache (AC1)', () => {
    answer('r1', chat('one'), model('a'), { input: 1000, created: 900 }, { now: T0 })

    // same model
    expect(answer('r1', chat('one', 'two'), model('a'), { input: 1100, cached: 900 }, { now: T0 + MIN }).sw).toBeUndefined()

    // different conversation (other first input)
    resetConversationCache()
    answer('r1', chat('other'), model('a'), { input: 1000, created: 900 }, { now: T0 })
    expect(answer('r1', chat('x', 'y'), model('b'), { input: 1100 }, { now: T0 + MIN }).sw).toBeUndefined()

    // expired after the default TTL
    resetConversationCache()
    answer('r1', chat('stale'), model('a'), { input: 1000, created: 900 }, { now: T0 })
    expect(answer('r1', chat('stale', 'next'), model('b'), { input: 1100 }, { now: T0 + CACHE_TTL_DEFAULT_MS + 1 }).sw).toBeUndefined()

    // compacted history: the call itself is not flagged and the state is forgotten
    resetConversationCache()
    answer('r1', chat('c'), model('a'), { input: 1000, created: 900 }, { now: T0 })
    expect(answer('r1', chat('c', 'd'), model('b'), { input: 800 }, { now: T0 + MIN, compacted: true }).sw).toBeUndefined()
    expect(answer('r1', chat('c', 'd', 'e'), model('c'), { input: 800 }, { now: T0 + 2 * MIN }).sw).toBeUndefined()
  })

  it('keeps the context of an expired cache within the 1 hour TTL when the request asks for it', () => {
    const withTtl = (texts: string[]) => ({ ...chat(...texts), system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }] })
    expect(requestCacheTtlMs(withTtl(['x']))).toBe(CACHE_TTL_ONE_HOUR_MS)
    expect(requestCacheTtlMs(chat('x'))).toBe(CACHE_TTL_DEFAULT_MS)

    answer('r1', withTtl(['long']), model('a'), { input: 9000, created: 8000 }, { now: T0 })
    const later = answer('r1', withTtl(['long', 'follow']), model('b'), { input: 9100 }, { now: T0 + 30 * MIN })
    expect(later.sw?.fromModel).toBe('a')
  })

  it('treats a tool-loop round as the same turn: a model change between rounds is flagged (AC1)', () => {
    const round1 = { messages: [
      { role: 'user', content: 'run it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ] }
    answer('r1', round1, model('a'), { input: 3000, created: 2500 }, { now: T0 })
    const round2 = { messages: [...round1.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'more' }] }] }
    const r2 = answer('r1', round2, model('b'), { input: 3100 }, { now: T0 + 5_000 })
    expect(r2.sw?.fromModel).toBe('a')
  })

  it('uses the conversation id when the client sends one, and keeps conversations apart by it', () => {
    answer('r1', chat('same'), model('a'), { input: 1000, created: 900 }, { now: T0, conversationId: 'c-1' })
    expect(answer('r1', chat('same', 'next'), model('b'), { input: 1100 }, { now: T0 + MIN, conversationId: 'c-2' }).sw).toBeUndefined()
    expect(answer('r1', chat('same', 'next'), model('b'), { input: 1100 }, { now: T0 + MIN, conversationId: 'c-1' }).sw?.fromModel).toBe('a')
  })

  it('reports unknown token counts as null, never as zero (AC2)', () => {
    const turn = beginConversationTurn('r1', 'tok', undefined, chat('u'), T0)!
    settleConversationTurn(turn, { model: 'a', cacheTokens: 500, compacted: false }, T0)
    const next = beginConversationTurn('r1', 'tok', undefined, chat('u', 'v'), T0 + MIN)!
    expect(cacheSwitchOf(next, { model: model('b'), inputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, tokensUnknown: true, at: new Date() }))
      .toEqual({ fromModel: 'a', contextTokens: 500, rewrittenTokens: null, cost: null, reason: 'model_change' })
  })

  it('prices the rewritten tokens at the new model input rate, cache write rate when written (AC2)', () => {
    const turn = { storeSlot: 's', lookupSlot: 's', expectedKey: '', inputsKey: 'k', ttlMs: CACHE_TTL_DEFAULT_MS, prior: { model: 'a', contextTokens: 10_000 } }
    const priced = model('b', { inputPerMillion: 1, outputPerMillion: 2, cacheWritePerMillion: 1.25 } as ModelConfig['cost'])
    // 3000 input, 1000 read from cache: 2000 rewritten, written at the cache write rate
    const sw = cacheSwitchOf(turn, { model: priced, inputTokens: 3000, cachedInputTokens: 1000, cacheCreationInputTokens: 2000, tokensUnknown: false, at: new Date() })
    expect(sw?.rewrittenTokens).toBe(2000)
    expect(sw?.cost).toBeCloseTo(0.0025, 9)
    // the rewrite is capped by what the previous model had cached
    const capped = cacheSwitchOf({ ...turn, prior: { model: 'a', contextTokens: 500 } }, { model: priced, inputTokens: 3000, cachedInputTokens: 0, cacheCreationInputTokens: 0, tokensUnknown: false, at: new Date() })
    expect(capped?.rewrittenTokens).toBe(500)
    // 500 tokens at 1 USD per million input tokens
    expect(capped?.cost).toBeCloseTo(0.0005, 9)
  })
})

describe('conversation cache state for the inertia policy (ROUT-1201)', () => {
  let dir: string
  beforeEach(async () => {
    resetConversationCache()
    dir = await mkdtemp(join(tmpdir(), 'cc-'))
    vi.spyOn(CONFIG_PATHS, 'conversationCache', 'get').mockReturnValue(join(dir, 'conversation-cache.json'))
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('lists every model that holds the context, with its age', () => {
    answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    answer('r1', chat('hello', 'next'), model('b'), { input: 6000, created: 5000 }, { now: T0 + MIN })
    const turn = beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next', 'third'), T0 + 2 * MIN)!
    expect(turn.cached).toEqual([{ model: 'a', contextTokens: 4000, ts: T0 }, { model: 'b', contextTokens: 5000, ts: T0 + MIN }])
    expect(turn.prior?.model).toBe('b')
  })

  it('a compacted history clears the state', () => {
    answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    answer('r1', chat('hello', 'next'), model('a'), { input: 5000, cached: 4000 }, { now: T0 + MIN, compacted: true })
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next', 'third'), T0 + 2 * MIN)!.cached).toEqual([])
  })

  it('persisted state survives a restart; expired entries and a damaged file are dropped', async () => {
    const file = join(dir, 'conversation-cache.json')
    const t1 = beginConversationTurn('r1', 'tok', undefined, chat('hello'), T0)!
    t1.persist = true
    settleConversationTurn(t1, { model: 'a', cacheTokens: 4000, compacted: false }, T0)
    await conversationCacheWritten()
    expect(JSON.parse(await readFile(file, 'utf-8'))).toBeTruthy()
    // not persisted: stays out of the file
    answer('r1', chat('other'), model('x'), { input: 10, created: 10 }, { now: T0 })
    await conversationCacheWritten()
    expect(Object.keys(JSON.parse(await readFile(file, 'utf-8')))).toHaveLength(1)

    resetConversationCache() // restart
    const back = beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + MIN)
    expect(back?.cached).toEqual([{ model: 'a', contextTokens: 4000, ts: T0 }])
    resetConversationCache()
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 61 * MIN)?.cached).toEqual([]) // older than 1 hour: dropped on read
    resetConversationCache()
    await writeFile(file, '{ not json')
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + MIN)!.cached).toEqual([])
  })
})

describe('held model and pin release (ROUT-1214)', () => {
  let dir: string
  beforeEach(async () => {
    resetConversationCache()
    dir = await mkdtemp(join(tmpdir(), 'cc-'))
    vi.spyOn(CONFIG_PATHS, 'conversationCache', 'get').mockReturnValue(join(dir, 'conversation-cache.json'))
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('last is the model that served the previous turn, valid for one hour whatever the cache TTL', () => {
    answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 30 * MIN)!.last).toEqual({ model: 'a', ts: T0 })
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 59 * MIN)!.last?.model).toBe('a')
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 61 * MIN)!.last).toBeUndefined()
  })

  it('last is absent for a first turn, a different conversation, a compacted history and a failed call (state untouched)', () => {
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello'), T0)!.last).toBeUndefined()
    answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    expect(beginConversationTurn('r1', 'tok', undefined, chat('other', 'next'), T0 + MIN)!.last).toBeUndefined()
    // a failed call is never settled: the next turn still sees the previous model
    beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + MIN)
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 2 * MIN)!.last?.model).toBe('a')
    answer('r1', chat('hello', 'next'), model('a'), { input: 5000, cached: 4000 }, { now: T0 + 2 * MIN, compacted: true })
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next', 'third'), T0 + 3 * MIN)!.last).toBeUndefined()
  })

  it('a persisted conversation keeps its held model after a restart for one hour', async () => {
    const t1 = beginConversationTurn('r1', 'tok', undefined, chat('hello'), T0)!
    t1.persist = true
    settleConversationTurn(t1, { model: 'a', cacheTokens: 4000, compacted: false }, T0)
    await conversationCacheWritten()
    resetConversationCache() // restart
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 30 * MIN)!.last?.model).toBe('a')
    resetConversationCache()
    expect(beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + 61 * MIN)!.last).toBeUndefined()
  })

  const call = (m: ModelConfig) => ({ model: m, inputTokens: 5000, cachedInputTokens: 0, cacheCreationInputTokens: 0, tokensUnknown: false, at: new Date() })

  it('cacheSwitch carries pinReleased: the release reason, or upstream_failed when the engine kept the hold', () => {
    answer('r1', chat('hello'), model('a'), { input: 5000, created: 4000 }, { now: T0 })
    const turn = beginConversationTurn('r1', 'tok', undefined, chat('hello', 'next'), T0 + MIN)!
    expect(cacheSwitchOf(turn, call(model('b')))?.pinReleased).toBeUndefined() // no pin set: unchanged
    turn.pin = { held: 'a' }
    expect(cacheSwitchOf(turn, call(model('b')))?.pinReleased).toBe('upstream_failed')
    expect(cacheSwitchOf(turn, call(model('a')))).toBeUndefined() // the held model answered: nothing to report
    turn.pin = { held: 'a', released: 'limit' }
    expect(cacheSwitchOf(turn, call(model('b')))?.pinReleased).toBe('limit')
  })
})
