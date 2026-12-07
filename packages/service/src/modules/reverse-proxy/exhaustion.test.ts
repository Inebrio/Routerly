import { describe, it, expect, vi } from 'vitest'
import type { ProxyContext } from './context.js'
import { ExhaustionLog, exhaustionOf, recordAttemptFailure } from './exhaustion.js'
import { recallUpstreamError, forgetUpstreamError } from './last-upstream-error.js'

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
