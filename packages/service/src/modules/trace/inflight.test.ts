import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listInFlight } from './inflight.js'
import { closeTrace, openTrace, recordTrace, resetTraceStore } from './store.js'

const entry = (message: string, panel: string, details: Record<string, unknown> = {}) => ({ panel, message, details })

describe('listInFlight', () => {
  beforeEach(() => { resetTraceStore(); vi.useRealTimers() })

  it('lists an open trace with what is already known, no cost or tokens', () => {
    openTrace('t1', { routerId: 'r1' })
    recordTrace({ traceId: 't1', entry: entry('router:result', 'router-response', { final: [{ model: 'm1', weight: 1 }] }) })
    recordTrace({ traceId: 't1', entry: entry('model:request', 'request', { modelId: 'm1', provider: 'ollama' }), routerId: 'r1' })
    const [f] = listInFlight()
    expect(f).toMatchObject({ traceId: 't1', routerId: 'r1', modelId: 'm1', provider: 'ollama', attempts: 1, stage: 'model:request' })
    expect(f).not.toHaveProperty('cost')
    expect(f).not.toHaveProperty('inputTokens')
  })

  it('drops the request once its trace closes (no duplicate with the finished record)', () => {
    openTrace('t1')
    closeTrace('t1')
    expect(listInFlight()).toEqual([])
  })

  it('never lists a trace older than the buffer backstop (lost request is not pending for ever)', () => {
    vi.useFakeTimers()
    openTrace('old')
    vi.advanceTimersByTime(6 * 60 * 1000)
    expect(listInFlight()).toEqual([])
  })

  it('carries the routing decision, the caller and the summary cache, never a routing prompt (ROUT-296 AC2)', () => {
    openTrace('t1', { routerId: 'r1', caller: { tokenId: 'tok1', endUserId: 'alice', sessionId: 's1' } })
    recordTrace({ traceId: 't1', entry: entry('compactor:step', 'request', { id: 'llm-summary', outcome: 'applied', cached: true }) })
    recordTrace({ traceId: 't1', entry: entry('router:result', 'router-response', { final: [{ model: 'm1', weight: 1, prompt: 'secret guidance' }, { model: 'm2', weight: 0.5 }] }) })
    const [f] = listInFlight()
    expect(f).toMatchObject({
      tokenId: 'tok1', endUserId: 'alice', sessionId: 's1',
      modelId: 'm1', routing: { models: ['m1', 'm2'] }, summaryCached: true, stage: 'router:result',
    })
    expect(JSON.stringify(f)).not.toContain('secret guidance')
  })

  it('reports why the policies were skipped and a passthrough exception', () => {
    openTrace('t1')
    recordTrace({ traceId: 't1', entry: entry('router:result', 'router-response', { final: [{ model: 'only', weight: 1 }], note: 'single_candidate_bypass' }) })
    openTrace('t2')
    recordTrace({ traceId: 't2', entry: entry('router:exception', 'router-response', { targetModelId: 'exc-model' }) })
    const byId = Object.fromEntries(listInFlight().map((f) => [f.traceId, f]))
    expect(byId.t1).toMatchObject({ routing: { models: ['only'], note: 'single_candidate_bypass' } })
    expect(byId.t1).not.toHaveProperty('routedBy')
    expect(byId.t2).toMatchObject({ routedBy: 'exception', modelId: 'exc-model' })
    expect(byId.t2).not.toHaveProperty('routing')
  })

  it('says a summary was computed (not cached) and omits cache when no summary ran', () => {
    openTrace('t1')
    recordTrace({ traceId: 't1', entry: entry('compactor:step', 'request', { id: 'llm-summary', outcome: 'applied', cached: false }) })
    openTrace('t2')
    const byId = Object.fromEntries(listInFlight().map((f) => [f.traceId, f]))
    expect(byId.t1!.summaryCached).toBe(false)
    expect(byId.t2).not.toHaveProperty('summaryCached')
    expect(byId.t2).not.toHaveProperty('tokenId')
  })
})
