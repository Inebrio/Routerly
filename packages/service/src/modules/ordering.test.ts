import { describe, it, expect } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../core/index.js'
import { CONFIG_STORE, PROXY_PIPELINE } from '../core/tokens.js'
import type { ProxyContext } from './reverse-proxy/context.js'
import { readConfig, writeConfig, appendUsageRecord } from '../modules/config/loader.js'
import { coreModules } from './index.js'

// Registers all core modules against a fresh pipeline and asserts the per-phase
// processor order is exactly what Plan 4's lanes produced. This is the parity anchor:
// if a future edit reorders a processor within a phase, this test fails.
describe('core modules processor ordering', () => {
  it('produces the frozen per-phase processor sequence', async () => {
    const container = new ServiceContainer()
    const events = new EventBus()
    container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
    container.register(CONFIG_STORE, { readConfig, writeConfig, appendUsageRecord })
    for (const mod of coreModules) await mod.register({ container, events })
    const pipeline = container.resolve(PROXY_PIPELINE)
    const ids = (phase: string) => pipeline.orderedFor(phase).map((p) => p.id)

    // routing.auxiliary (ROUT-1110) marks the trace first; routing.tool-loop.ingress (ROUT-1074) and routing.conversation-cache.ingress (ROUT-1108) read the request before any request.preprocess rewrite.
    expect(ids('ingress')).toEqual(['trace.ingress', 'routing.auxiliary', 'routing.conversation-cache.ingress', 'routing.tool-loop.ingress', 'guardrail.ingress', 'trace.request-received','trace.content.received'])
    expect(ids('request.preprocess')).toEqual(['pii.input', 'guardrail.request', 'trace.content.preprocessed'])
    expect(ids('routing.prepare')).toEqual(['routing.prepare', 'routing.memory'])
    expect(ids('upstream.prepare')).toEqual(['privacy.upstream', 'budget.upstream', 'compactor.apply', 'trace.content.to-provider'])
    // routing.tool-loop.memory runs last among the answer processors: a response a guardrail blocks is not remembered (ROUT-1074).
    expect(ids('response.postprocess')).toEqual(['trace.content.from-provider', 'pii.output', 'guardrail.response', 'response.rewrite', 'pii.restore', 'routing.tool-loop.memory', 'trace.content.postprocessed'])
    // experiments.judge runs last: it scores the answer after usage and trace
    // recorded the call, and only when an experiment routed it (T72).
    expect(ids('finalize').filter((id) => id !== 'routing.tool-loop.failed')).toEqual(['usage.finalize', 'trace.finalize', 'experiments.judge'])
    // routing.tool-loop.failed adds its entry while the trace is still open (ROUT-1075).
    expect(ids('finalize').indexOf('routing.tool-loop.failed')).toBeLessThan(ids('finalize').indexOf('trace.finalize'))
  })
})
