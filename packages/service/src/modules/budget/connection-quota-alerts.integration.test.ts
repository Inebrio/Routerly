import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

// Real lane (forwardAnthropicOAuth), real health/fault path (handleProviderResult -> recordFault), real
// quota store and alert module, a fake Anthropic upstream over HTTP. Only the config read, usage
// tracking and the notification sink are stubbed. ROUT-1294 AC1 and AC2.
let connections: unknown[] = []
vi.mock('../config/loader.js', async (orig) => ({
  ...(await orig<typeof import('../config/loader.js')>()),
  readConfig: vi.fn(async (name: string) => (name === 'connections' ? connections : name === 'usage' ? [] : [])),
}))
vi.mock('../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))

import { emitEvent } from '../notifications/emitter.js'
import { forwardAnthropicOAuth } from '../reverse-proxy/lanes/oauthForward.js'
import { clearProviderQuota, restoreProviderQuota } from './provider-quota.js'
import { InMemoryResilienceStore } from '../resilience/store.js'
import { setResilienceStore } from '../resilience/index.js'
import { flushConnectionQuotaAlerts, resetConnectionQuotaAlerts } from './connection-quota-alerts.js'

const A = 'anthropic-ratelimit-'
const RESET1 = Math.floor(Date.now() / 1000) + 3 * 3600
const RESET2 = RESET1 + 5 * 3600

/** What the fake upstream answers next: status and quota headers. */
let answer: { status: number; headers: Record<string, string> } = { status: 200, headers: {} }
let upstream: Server
let endpoint = ''

beforeAll(async () => {
  upstream = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const { status, headers } = answer
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(status === 200
        ? { type: 'message', id: 'msg_1', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 2 } }
        : { type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited' } }))
    })
  })
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>(r => upstream.close(() => r())))
afterEach(() => {
  setResilienceStore(undefined)
  resetConnectionQuotaAlerts()
  clearProviderQuota()
  vi.mocked(emitEvent).mockClear()
})

const router: RouterConfig = { id: 'r1', name: 'Test', tokens: [], members: [], models: [{ modelId: 'claude-max' }] }

async function call(n = 1): Promise<number[]> {
  const model = {
    id: 'claude-max', name: 'Claude Max', provider: 'anthropic-oauth', connectionId: 'c1', endpoint,
    apiKey: 'sk-ant-oat-test', cost: { inputPerMillion: 0, outputPerMillion: 0 },
  } as unknown as ModelConfig
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as any)
  app.addHook('preHandler', async (req: any) => { req.router = router })
  app.post('/v1/messages', async (req, reply) => {
    const r = await forwardAnthropicOAuth(req, reply, model, { attribution: { routerId: 'r1', token: undefined } })
    const f = r as { status?: unknown } | undefined
    return typeof f?.status === 'number' ? reply.code(f.status).send('failed') : r
  })
  await app.ready()
  const payload = { model: 'claude-max', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }
  const res = await Promise.all(Array.from({ length: n }, () =>
    app.inject({ method: 'POST', url: '/v1/messages', headers: { 'content-type': 'application/json' }, payload })))
  await app.close()
  await flushConnectionQuotaAlerts()
  return res.map(r => r.statusCode)
}

/** A rejected 5h window with the given reset (unix seconds). */
const rejectedAt = (reset: number) => ({
  status: 429, headers: { [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: String(reset), [`${A}unified-5h-status`]: 'rejected' },
})
const reading = (pct: number, reset = RESET1) => ({
  status: 200, headers: { [`${A}unified-5h-utilization`]: String(pct / 100), [`${A}unified-5h-reset`]: String(reset), [`${A}unified-5h-status`]: 'allowed' },
})
const rejected = {
  status: 429, headers: { [`${A}unified-5h-utilization`]: '1', [`${A}unified-5h-reset`]: String(RESET1), [`${A}unified-5h-status`]: 'rejected', [`${A}unified-status`]: 'rejected', [`${A}unified-reset`]: String(RESET1) },
}

/** The sequence of AC1: 55%, 85%, 90%, three concurrent rejected 429s, then the next period at 10%. */
async function sequence(): Promise<void> {
  for (const pct of [55, 85, 90]) { answer = reading(pct); expect(await call()).toEqual([200]) }
  answer = rejected
  expect(await call(3)).toEqual([429, 429, 429])
  answer = reading(10, RESET2)
  expect(await call()).toEqual([200])
}

const quotaEvents = () => vi.mocked(emitEvent).mock.calls
  .filter(c => String(c[0]).startsWith('budget.quota_'))
  .map(c => ({ event: c[0], ...(c[2] as Record<string, unknown>) }))

const conn = (alertAt?: number[]) => ({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude Max', credentials: {}, enabled: true, ...(alertAt ? { quota: { alertAt } } : {}) })

describe('connection quota alerts through the subscription lane (ROUT-1294)', () => {
  it('AC1: [50,80] -> two thresholds (50, 80), one exhaustion for three concurrent 429s, one reset', async () => {
    connections = [conn([50, 80])]
    await sequence()
    expect(quotaEvents()).toEqual([
      expect.objectContaining({ event: 'budget.quota_threshold_reached', connectionId: 'c1', window: 'unified-5h', threshold: 50, pct: 55 }),
      expect.objectContaining({ event: 'budget.quota_threshold_reached', window: 'unified-5h', threshold: 80, pct: 85 }),
      expect.objectContaining({ event: 'budget.quota_exhausted', window: 'unified-5h', pct: 100, resetsAt: new Date(RESET1 * 1000).toISOString() }),
      expect.objectContaining({ event: 'budget.quota_reset', window: 'unified-5h', pct: 10, resetsAt: new Date(RESET1 * 1000).toISOString() }),
    ])
  })

  it('AC1 with the real pause and no traffic at the reset: the timer announces it once, the next reading does not repeat it', async () => {
    connections = [conn([50, 80])]
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    const reset = Math.ceil(Date.now() / 1000) + 2
    for (const pct of [55, 85]) { answer = reading(pct, reset); await call() }
    answer = rejectedAt(reset)
    expect(await call(3)).toEqual([429, 429, 429])
    expect(store.isAvailable({ level: 'connection', id: 'c1' })).toBe(false)
    await new Promise(r => setTimeout(r, reset * 1000 - Date.now() + 300))
    await flushConnectionQuotaAlerts()
    expect(store.isAvailable({ level: 'connection', id: 'c1' })).toBe(true)
    answer = reading(10, reset + 5 * 3600)
    expect(await call()).toEqual([200])
    expect(quotaEvents().map(e => e.event)).toEqual([
      'budget.quota_threshold_reached', 'budget.quota_threshold_reached', 'budget.quota_exhausted', 'budget.quota_reset',
    ])
    expect(quotaEvents()[3]).not.toHaveProperty('pct')
  })

  it('AC5: after a restore at 85% with [80], a reading at 86% through the lane sends nothing', async () => {
    connections = [conn([80])]
    restoreProviderQuota('c1', 'unified-5h', { unit: 'percent', limit: 100, used: 85, resetsAt: new Date(RESET1 * 1000), readAt: Date.now() - 60_000 })
    answer = reading(86)
    expect(await call()).toEqual([200])
    expect(quotaEvents()).toEqual([])
  })

  it.each([[undefined], [[]]])('AC2: alertAt %j -> no event from the connection', async (alertAt) => {
    connections = [conn(alertAt)]
    await sequence()
    expect(quotaEvents()).toEqual([])
  })
})
