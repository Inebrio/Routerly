import { describe, it, expect, vi } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

const { mockTrack } = vi.hoisted(() => ({ mockTrack: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./tracker.js', () => ({ trackUsage: mockTrack }))
vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModelsIncludingDisabled: async () => [{ id: 'm1' }],
}))
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn().mockResolvedValue({}) }))

import { usageModule } from './index.js'

async function run(blockedBy?: string) {
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await usageModule.register({ container, events: new EventBus() })
  const p = container.resolve(PROXY_PIPELINE).orderedFor('finalize')[0]!
  await p.run({ router: { id: 'r1', models: [{ modelId: 'm1' }] }, traceId: 't', blockedBy } as unknown as ProxyContext)
}

describe('usage.finalize: budget rejection (ROUT-532)', () => {
  it('records a blocked completion call without guardrailTriggered', async () => {
    mockTrack.mockClear()
    await run('budget')
    expect(mockTrack).toHaveBeenCalledTimes(1)
    const arg = mockTrack.mock.calls[0]![0]
    expect(arg).toMatchObject({ outcome: 'blocked', callType: 'completion', blockedBy: 'budget' })
    expect(arg.guardrailTriggered).toBeUndefined()
  })
  it('guardrail block keeps callType guardrail', async () => {
    mockTrack.mockClear()
    await run('rule1')
    expect(mockTrack.mock.calls[0]![0]).toMatchObject({ callType: 'guardrail', guardrailTriggered: 'rule1' })
  })
})
