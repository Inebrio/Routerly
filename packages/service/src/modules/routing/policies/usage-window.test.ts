import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../../usage/usageStore.js', () => ({ readUsageRecords: vi.fn(async () => []) }))

import { readUsageRecords } from '../../usage/usageStore.js'
import { healthPolicy } from './health.js'
import { performancePolicy } from './performance.js'
import { fairnessPolicy } from './fairness.js'
import { rateLimitPolicy } from './rate-limit.js'
import type { PolicyFn } from './types.js'
import type { ModelConfig } from '@routerly/shared'

// ROUT-740: every policy that scans usage must ask the store for its own window only,
// so per-request cost depends on the window and not on the whole usage history.
const model = { id: 'm1', name: 'm1', provider: 'openai', endpoint: 'https://x', cost: { inputPerMillion: 1, outputPerMillion: 1 } } as ModelConfig

afterEach(() => vi.clearAllMocks())

const cases: Array<[string, PolicyFn, number]> = [
  ['health', healthPolicy, 20],
  ['performance', performancePolicy, 20],
  ['fairness', fairnessPolicy, 60],
  ['rate-limit', rateLimitPolicy, 1],
]

describe('usage-scanning policies read a bounded window', () => {
  it.each(cases)('%s asks for sinceMs = now - default window', async (_n, policy, defaultMin) => {
    const before = Date.now()
    await policy({ candidates: [{ model }], config: {} } as never)
    const arg = vi.mocked(readUsageRecords).mock.calls[0]![0]
    expect(arg?.sinceMs).toBeGreaterThanOrEqual(before - defaultMin * 60_000)
    expect(arg?.sinceMs).toBeLessThanOrEqual(Date.now() - defaultMin * 60_000)
  })

  it.each(cases)('%s honours a configured windowMinutes', async (_n, policy) => {
    const before = Date.now()
    await policy({ candidates: [{ model }], config: { windowMinutes: 5 } } as never)
    const arg = vi.mocked(readUsageRecords).mock.calls[0]![0]
    expect(arg?.sinceMs).toBeGreaterThanOrEqual(before - 5 * 60_000)
    expect(arg?.sinceMs).toBeLessThanOrEqual(Date.now() - 5 * 60_000)
  })
})
