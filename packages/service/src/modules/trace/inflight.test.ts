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
})
