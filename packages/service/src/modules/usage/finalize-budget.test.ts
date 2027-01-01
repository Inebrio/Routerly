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

describe('usage.finalize: block on a router with no resolvable model (RLY-615)', () => {
  const recorded = async (router: Record<string, unknown>, blockedBy = 'rule1', requested?: string) => {
    mockTrack.mockClear()
    const container = new ServiceContainer()
    container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
    await usageModule.register({ container, events: new EventBus() })
    const p = container.resolve(PROXY_PIPELINE).orderedFor('finalize')[0]!
    await p.run({ router: { id: 'r1', ...router }, request: { model: requested }, traceId: 't', blockedBy } as unknown as ProxyContext)
    expect(mockTrack).toHaveBeenCalledTimes(1)
    return mockTrack.mock.calls[0]![0]
  }
  const passthrough = { kind: 'passthrough', models: [{ modelId: '__passthrough__' }] }

  it('passthrough router: the model the client asked for', async () => {
    expect(await recorded(passthrough, 'rule1', 'gpt-4o')).toMatchObject({ outcome: 'blocked', callType: 'guardrail', modelId: 'gpt-4o' })
  })
  it('passthrough router, request without a model: unknown', async () => {
    expect(await recorded(passthrough)).toMatchObject({ modelId: 'unknown' })
  })
  it.each(['orchestrator', 'router'])('%s without models: unknown, not the requested name', async (kind) => {
    expect(await recorded({ kind, models: [] }, 'rule1', 'gpt-4o')).toMatchObject({ outcome: 'blocked', modelId: 'unknown' })
  })
  it("budget block of an orchestrator candidate: recorded on the candidate, under its orchestrator (RLY-739)", async () => {
    mockTrack.mockClear()
    const container = new ServiceContainer()
    container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
    await usageModule.register({ container, events: new EventBus() })
    const p = container.resolve(PROXY_PIPELINE).orderedFor('finalize')[0]!
    await p.run({ router: { id: 'o1', models: [] }, orchestratorId: 'o1', blockedRouter: { id: 'a1', models: [{ modelId: 'm1' }] }, request: {}, traceId: 't', blockedBy: 'budget' } as unknown as ProxyContext)
    expect(mockTrack.mock.calls[0]![0]).toMatchObject({ routerId: 'a1', orchestratorId: 'o1', outcome: 'blocked', blockedBy: 'budget', errorStatus: 429 })
  })
  it('budget rejection: a blocked completion with 429', async () => {
    expect(await recorded(passthrough, 'budget', 'gpt-4o')).toMatchObject({ callType: 'completion', errorStatus: 429, modelId: 'gpt-4o' })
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
