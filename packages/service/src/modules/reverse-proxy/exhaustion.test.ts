import { describe, it, expect, vi } from 'vitest'
import type { ProxyContext } from './context.js'
import { ExhaustionLog, exhaustionOf, recordAttemptFailure } from './exhaustion.js'
import { recallUpstreamError, forgetUpstreamError } from './last-upstream-error.js'
import type { ModelConfig } from '@routerly/shared'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { setResilienceStore } from '../resilience/index.js'

const GENERIC = 'All candidate models failed or are budget-exhausted.'

describe('ExhaustionLog.decide (ROUT-1002)', () => {
  it('answers 503 with the lane wording when nothing was tried', () => {
    const log = new ExhaustionLog()
    expect(log.decide('openai', GENERIC)).toEqual({
      kind: 'block',
      status: 503,
      body: { error: { message: GENERIC, type: 'server_error' } },
    })
  })

  it('a retriable upstream 5xx gives 503 with the provider Retry-After', () => {
    const log = new ExhaustionLog()
    log.recordFailure({ status: 503, body: {}, text: '503 overloaded', transient: true, headers: { 'retry-after': '5' } })
    expect(log.decide('anthropic', 'All candidate models are budget-exhausted or unavailable.')).toEqual({
      kind: 'block',
      status: 503,
      body: { type: 'error', error: { type: 'overloaded_error', message: 'All candidate models are budget-exhausted or unavailable. Last failure: 503 overloaded.' } },
      headers: { 'retry-after': '5' },
    })
  })

  it('a provider 429 keeps its own body and Retry-After', () => {
    const log = new ExhaustionLog()
    const providerBody = { error: { message: 'slow down', type: 'rate_limit_error' } }
    log.recordFailure({ status: 429, body: providerBody, text: '429 slow down', transient: true, headers: { 'retry-after': '7' } })
    expect(log.decide('openai', GENERIC)).toEqual({
      kind: 'block',
      status: 429,
      body: providerBody,
      headers: { 'retry-after': '7' },
    })
  })

  it('a deterministic 400 does not hide a retriable failure of an earlier candidate', () => {
    const log = new ExhaustionLog()
    log.recordFailure({ status: 429, body: { error: { message: 'rl', type: 'rate_limit_error' } }, text: '429 rl', transient: true, headers: { 'retry-after': '3' } })
    log.recordFailure({ status: 400, body: { error: { message: 'bad mapping' } }, text: '400 bad mapping', transient: false })
    const answer = log.decide('openai', GENERIC)
    expect(answer.status).toBe(429)
    expect(answer.headers).toEqual({ 'retry-after': '3' })
  })

  it('a transient failure without HTTP status (network) is retriable, an auth fault is not', () => {
    const transient = new ExhaustionLog()
    transient.recordFailure({ text: 'ECONNRESET', transient: true })
    expect(transient.decide('openai', GENERIC)).toMatchObject({ status: 503, headers: { 'retry-after': '2' } })

    const auth = new ExhaustionLog()
    auth.recordFailure({ text: 'OpenAIOAuthCredentialError', transient: false })
    expect(auth.decide('openai', GENERIC)).toEqual({
      kind: 'block',
      status: 503,
      body: { error: { message: `${GENERIC} Last failure: OpenAIOAuthCredentialError.`, type: 'server_error' } },
    })
  })

  it('only deterministic 4xx: the last one is returned in the upstream body, without headers', () => {
    const log = new ExhaustionLog()
    log.recordFailure({ status: 401, body: { error: { message: 'first' } }, text: '401 first', transient: false, model: { provider: 'openai' } })
    log.recordFailure({ status: 404, body: { error: { message: 'model gone' } }, text: '404 model gone', transient: false, model: { provider: 'openai' } })
    expect(log.decide('openai', GENERIC)).toEqual({
      kind: 'block',
      status: 404,
      body: { error: { message: 'model gone' } },
    })
  })

  it('a cooldown that removed a candidate makes the answer 429 with Retry-After from the cooldown end', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      const log = new ExhaustionLog()
      log.recordFailure({ status: 400, body: { error: { message: 'bad' } }, text: '400 bad', transient: false })
      log.recordCooldowns([{ modelId: 'anthropic/m', level: 'connection', reason: 'cooldown', until: 1_000_000 + 12_500 }])
      const answer = log.decide('openai', GENERIC)
      expect(answer.status).toBe(429)
      expect(answer.headers).toEqual({ 'retry-after': '13' })
      expect(answer.body).toEqual({ error: { message: `${GENERIC} Last failure: 400 bad.`, type: 'rate_limit_error' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a lockout does not count as a cooldown', () => {
    const log = new ExhaustionLog()
    log.recordFailure({ status: 401, body: { error: { message: 'no' } }, text: '401 no', transient: false })
    log.recordCooldowns([{ modelId: 'x/m', level: 'model', reason: 'lockout', until: Date.now() + 60_000 }])
    expect(log.decide('openai', GENERIC).status).toBe(401)
  })

  it('a cooldown without an end time answers with the router cooldown as Retry-After', () => {
    const log = new ExhaustionLog()
    log.recordCooldowns([{ modelId: 'x/m', level: 'model', reason: 'cooldown' }])
    expect(log.decide('anthropic', 'All candidate models are budget-exhausted or unavailable.')).toMatchObject({
      status: 429,
      headers: { 'retry-after': '2' },
    })
  })
})

describe('recordAttemptFailure (ROUT-1002)', () => {
  function ctxWith(fields: Partial<ProxyContext>): ProxyContext {
    return { protocol: 'openai', router: { id: 'r-exh', kind: 'router' }, ...fields } as unknown as ProxyContext
  }

  it('records the HTTP status, the Retry-After and the transient flag of the stashed answer', () => {
    const ctx = ctxWith({
      attemptError: new Error('429'),
      attemptResponse: { status: 429, body: { error: { message: 'rl' } }, headers: { 'retry-after': '4' } },
    })
    recordAttemptFailure(ctx)
    expect(exhaustionOf(ctx).decide('openai', GENERIC)).toMatchObject({ status: 429, headers: { 'retry-after': '4' } })
    forgetUpstreamError('r-exh')
  })

  it('adds retry-after to a forwarded 429 without one when the provider declared the end of the pause (ROUT-1089)', () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    try {
      const model = { id: 'max/opus', provider: 'anthropic', connectionId: 'c-max' } as unknown as ModelConfig
      store.record({ level: 'connection', id: 'c-max' }, { category: 'quota', resetAt: Date.now() + 90_000, origin: 'provider', window: 'unified-7d', reason: 'provider-limit' })
      const ctx = ctxWith({ attemptError: new Error('429'), attemptResponse: { status: 429, body: { error: { message: 'limit' } } } })
      recordAttemptFailure(ctx, model)
      const answer = exhaustionOf(ctx).decide('openai', GENERIC)
      expect(answer.status).toBe(429)
      expect(Number(answer.headers?.['retry-after'])).toBeGreaterThanOrEqual(89)
      expect(Number(answer.headers?.['retry-after'])).toBeLessThanOrEqual(90)
    } finally {
      setResilienceStore(undefined)
      forgetUpstreamError('r-exh')
    }
  })

  it('keeps the provider retry-after of a 429, and adds none when the pause is a progressive wait', () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    try {
      const model = { id: 'm', provider: 'openai', connectionId: 'c1' } as unknown as ModelConfig
      store.record({ level: 'connection', id: 'c1' }, { category: 'rate-limit' })
      const ctx = ctxWith({ attemptError: new Error('429'), attemptResponse: { status: 429, body: {} } })
      recordAttemptFailure(ctx, model)
      // No declared end: the router's own short wait, as before.
      expect(exhaustionOf(ctx).decide('openai', GENERIC).headers).toEqual({ 'retry-after': '2' })
    } finally {
      setResilienceStore(undefined)
      forgetUpstreamError('r-exh')
    }
  })

  it('remembers a deterministic upstream 4xx for the router, as before', () => {
    const ctx = ctxWith({
      attemptError: new Error('401'),
      attemptResponse: { status: 401, body: { error: { message: 'bad key' } } },
    })
    recordAttemptFailure(ctx)
    expect(recallUpstreamError('r-exh')?.status).toBe(401)
    forgetUpstreamError('r-exh')
  })

  it('records nothing for a local skip (no stashed error)', () => {
    const ctx = ctxWith({})
    recordAttemptFailure(ctx)
    expect(exhaustionOf(ctx).decide('openai', GENERIC)).toEqual({
      kind: 'block',
      status: 503,
      body: { error: { message: GENERIC, type: 'server_error' } },
    })
  })

  it('shares one log through the context (orchestrator candidate views read the same object)', () => {
    const ctx = ctxWith({})
    expect(exhaustionOf(ctx)).toBe(exhaustionOf(ctx))
  })
})

describe('ExhaustionLog with declared provider pauses (ROUT-1089)', () => {
  const H = 3_600_000
  const pause = (connection: string, inMs: number) => ({ modelId: `${connection}/m`, connection, until: Date.now() + inMs, origin: 'provider' as const })

  it('only pauses (children A and C paused): the provider-limit 429 with retry-after at the first reset', () => {
    const log = new ExhaustionLog()
    log.recordPauses([pause('A', 3 * H)])
    log.recordPauses([pause('C', H)])
    const answer = log.decide('anthropic', GENERIC)
    expect(answer.status).toBe(429)
    expect(Number(answer.headers?.['retry-after'])).toBeGreaterThanOrEqual(H / 1000 - 1)
    expect(Number(answer.headers?.['retry-after'])).toBeLessThanOrEqual(H / 1000)
    expect((answer.body as any).error).toMatchObject({ type: 'rate_limit_error' })
    expect((answer.body as any).error.message).toMatch(/^Provider usage limit reached on connections "A" .*"C"/)
  })

  it('a pause and a real transient failure: the shorter wait (the 503 retry-after 5 s), the exhaustion text with the paused connection', () => {
    const log = new ExhaustionLog()
    log.recordPauses([pause('A', 3 * H)])
    log.recordFailure({ status: 503, body: {}, text: '503 overloaded', transient: true, headers: { 'retry-after': '5' } })
    const answer = log.decide('openai', GENERIC)
    expect(answer.status).toBe(429)
    expect(answer.headers).toEqual({ 'retry-after': '5' })
    expect((answer.body as any).error.message).toMatch(/^All candidate models failed.* Last failure: 503 overloaded\. Provider usage limit reached on connection "A" \(resets at .+Z\)\.$/)
  })

  it('a pause that ends before the real failure\'s wait: the first reset wins', () => {
    const log = new ExhaustionLog()
    log.recordPauses([pause('A', 10_000)])
    log.recordFailure({ status: 503, body: {}, text: '503 overloaded', transient: true, headers: { 'retry-after': '60' } })
    expect(log.decide('openai', GENERIC).headers).toEqual({ 'retry-after': '10' })
  })
})

describe('ExhaustionLog.decide for a routing refusal (ROUT-1001)', () => {
  const TEXT = 'No model of this router can serve this request: 2 excluded by the policy context.'

  it('a policy exclusion that ends with time gives 429 with Retry-After to its end', () => {
    const log = new ExhaustionLog()
    log.recordRecoveries([Date.now() + 42_000])
    const answer = log.decide('anthropic', 'No model of this router is currently available: 1 excluded by the policy rate-limit.')
    expect(answer.status).toBe(429)
    expect(Number(answer.headers?.['retry-after'])).toBeGreaterThanOrEqual(41)
    expect(Number(answer.headers?.['retry-after'])).toBeLessThanOrEqual(42)
    expect(answer.body).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } })
  })

  it.each([
    ['anthropic', { type: 'error', error: { type: 'api_error', message: TEXT } }],
    ['openai', { error: { message: TEXT, type: 'server_error' } }],
  ] as const)('nothing recovers with time: %s gets a 503 the client must not retry', (protocol, body) => {
    const log = new ExhaustionLog()
    log.markUnroutable()
    expect(log.decide(protocol, TEXT)).toEqual({ kind: 'block', status: 503, body, headers: { 'x-should-retry': 'false' } })
  })

  it('a cooldown wins over an unroutable refusal (orchestrator: one router cooled, one unroutable)', () => {
    const log = new ExhaustionLog()
    log.markUnroutable()
    log.recordCooldowns([{ modelId: 'a', level: 'model', reason: 'cooldown', until: Date.now() + 9_000 }])
    const answer = log.decide('openai', TEXT)
    expect(answer.status).toBe(429)
    expect(answer.headers?.['x-should-retry']).toBeUndefined()
  })

  it('a transient failure of another candidate wins over an unroutable refusal', () => {
    const log = new ExhaustionLog()
    log.markUnroutable()
    log.recordFailure({ status: 503, body: {}, text: '503 overloaded', transient: true, headers: { 'retry-after': '5' } })
    expect(log.decide('openai', TEXT)).toMatchObject({ status: 503, headers: { 'retry-after': '5' } })
  })
})
