import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SpendGroupConfig, UsageRecord } from '@routerly/shared'

// Real execute, budget, tracker and usage read; only the config files, the provider
// adapter and the notification sink are stubbed. ROUT-625 AC1: a group ceiling
// summed over several routers stops their calls, streaming and not.
const stored: UsageRecord[] = []
let groups: SpendGroupConfig[] = []
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (name: string) => (name === 'usage' ? stored : name === 'spendGroups' ? groups : [])),
  appendUsageRecord: vi.fn(async (r: UsageRecord) => { stored.push(r) }),
  appendUsageRecords: vi.fn(async (rs: UsageRecord[]) => { stored.push(...rs) }),
}))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../provider/registry.js', () => ({
  getProviderAdapter: vi.fn(() => ({
    chatCompletion: vi.fn(async () => ({
      id: 'c', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })),
    streamCompletion: vi.fn(() => (async function* () {
      yield { choices: [{ delta: { content: 'ok' } }] }
      yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }
    })()),
  })),
}))

import { llmChat, llmStream, BudgetExceededError } from './execute.js'
import { resetPendingUsage } from '../usage/pending.js'

afterEach(() => { stored.length = 0; groups = []; resetPendingUsage() })

const model = { id: 'm1', name: 'm1', provider: 'openai', endpoint: 'https://x', cost: { inputPerMillion: 1, outputPerMillion: 1 } } as never
const ctx = (routerId: string) => ({ routerId, router: { id: routerId, name: routerId, tokens: [], members: [], models: [{ modelId: 'm1' }], policies: [] }, callType: 'completion' as const }) as never
const req = { messages: [{ role: 'user', content: 'hi' }] } as never
const group = (id: string, routerIds: string[], calls: number, parentId?: string): SpendGroupConfig =>
  ({ id, name: id, routerIds, limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: calls }], ...(parentId ? { parentId } : {}), createdAt: '2026-01-01T00:00:00Z' })

async function stream(routerId: string) {
  const res = await llmStream(req, model, ctx(routerId))
  for await (const _ of res.chunks) { /* drain */ }
}

describe('spend group ceiling on real calls (ROUT-625 AC1)', () => {
  it('two routers share one ceiling: stream and non-stream stop at the sum', async () => {
    groups = [group('team', ['r1', 'r2'], 2)]
    await llmChat(req, model, ctx('r1'))           // 1: router one, non-stream
    await stream('r2')                              // 2: router two, stream
    await expect(llmChat(req, model, ctx('r1'))).rejects.toThrow(BudgetExceededError)
    await expect(stream('r2')).rejects.toThrow(BudgetExceededError)
    // a router outside the group is untouched
    await expect(llmChat(req, model, ctx('other'))).resolves.toBeDefined()
  })

  it('the parent ceiling stops the child routers', async () => {
    groups = [group('org', ['r0'], 3), group('team', ['r1'], 10, 'org')]
    await llmChat(req, model, ctx('r0'))
    await llmChat(req, model, ctx('r1'))
    await stream('r1')                              // org total = 3
    await expect(llmChat(req, model, ctx('r1'))).rejects.toThrow(BudgetExceededError)
    await expect(stream('r1')).rejects.toThrow(BudgetExceededError)
    await expect(llmChat(req, model, ctx('r0'))).rejects.toThrow(BudgetExceededError)
  })

  it('without groups nothing changes', async () => {
    for (let i = 0; i < 4; i++) await llmChat(req, model, ctx('r1'))
    expect(stored.filter(r => r.outcome === 'success').length).toBe(4)
  })
})
