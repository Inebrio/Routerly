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

async function run(blockedBy?: string, noModelsError?: string, models: unknown[] = [{ modelId: 'm1' }]) {
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await usageModule.register({ container, events: new EventBus() })
  const p = container.resolve(PROXY_PIPELINE).orderedFor('finalize')[0]!
  await p.run({ router: { id: 'r1', models }, traceId: 't', blockedBy, noModelsError } as unknown as ProxyContext)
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

describe('usage.finalize: router without models (ROUT-794)', () => {
  it('records an error row with modelId unknown when the router has no models', async () => {
    mockTrack.mockClear()
    await run(undefined, 'no_models_available', [])
    expect(mockTrack.mock.calls[0]![0]).toMatchObject({ outcome: 'error', errorMessage: 'no_models_available', modelId: 'unknown', callType: 'completion' })
  })
  it('attributes to the first model when present', async () => {
    mockTrack.mockClear()
    await run(undefined, 'all_models_excluded_by_policies')
    expect(mockTrack.mock.calls[0]![0]).toMatchObject({ outcome: 'error', model: { id: 'm1' } })
  })
  it('records nothing without either flag', async () => {
    mockTrack.mockClear()
    await run()
    expect(mockTrack).not.toHaveBeenCalled()
  })
})
