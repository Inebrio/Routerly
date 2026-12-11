/**
 * Accessory requests (ROUT-1110). The fixtures keep the shape of the requests Claude Code sends (system
 * blocks, class header, no tools), with the system prompts cut to the opening sentence and the text made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { countAuxiliary, matchesAuxiliary, type CallConfig, type ModelConfig, type RouterConfig, type TraceEntry } from '@routerly/shared'

vi.mock('../reverse-proxy/execute.js', () => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('./intent/classifier.js', () => ({ classifyIntent: vi.fn() }))

import { auxiliaryIngress, recognizeAuxiliary, REQUEST_CLASS_HEADER } from './auxiliary-request.js'
import { requestDigest } from './request-content.js'
import { rankingState } from './ranking/decision-model.js'
import { decideCallConfig } from './call-config-policies.js'
import { llmPolicy } from './policies/llm.js'
import { semanticIntentPolicy } from './policies/semantic-intent.js'
import type { PolicyInput } from './policies/types.js'
import { classifyIntent } from './intent/classifier.js'
import { llmChat } from '../reverse-proxy/execute.js'
import { writeConfig } from '../config/loader.js'
import { readUsageRecords } from '../usage/usageStore.js'
import { getTraceAuxiliary, openTrace, resetTraceStore } from '../trace/store.js'
import { listInFlight } from '../trace/inflight.js'
import { trackUsage } from '../usage/tracker.js'
import { groupTimeline } from '../usage/timeline.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

afterEach(() => { vi.clearAllMocks(); resetTraceStore() })

const CLASSIFIER = 'You are a security monitor for autonomous AI coding agents.'
const TITLE = 'You are naming a coding session so the user can pick it out of a long list of sessions.'
const SUMMARY = 'Write a short summary label describing what these tool calls accomplished.'
const TRANSCRIPT = `<transcript>\n${'user: SECRET-TRANSCRIPT-LINE rm -rf build\n'.repeat(2000)}</transcript>`

const classifier = {
  model: 'claude-sonnet-5-5',
  max_tokens: 64,
  system: [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.334;' },
    { type: 'text', text: `${CLASSIFIER}\n\n## Context\n(shortened)`, cache_control: { type: 'ephemeral' } },
  ],
  messages: [{ role: 'user', content: [{ type: 'text', text: TRANSCRIPT }] }],
}
const aux = { [REQUEST_CLASS_HEADER]: 'auxiliary' }

describe('recognizeAuxiliary', () => {
  it('recognises a classifier request with the header and without it', () => {
    expect(recognizeAuxiliary(aux, classifier)).toEqual({ kind: 'classifier', via: 'header' })
    expect(recognizeAuxiliary({}, classifier)).toEqual({ kind: 'classifier', via: 'signature' })
    // The second stage of the real classifier asks for a long answer: size says nothing.
    expect(recognizeAuxiliary({}, { ...classifier, max_tokens: 8192 })?.kind).toBe('classifier')
  })

  it('never takes a request with tools, a declared work class, or a signature quoted by the user', () => {
    expect(recognizeAuxiliary(aux, { ...classifier, tools: [{ name: 'Bash', input_schema: {} }] })).toBeUndefined()
    expect(recognizeAuxiliary({}, { ...classifier, functions: [{ name: 'f' }] })).toBeUndefined()
    for (const cls of ['main', 'subagent', 'workflow', 'compaction', 'something-new']) {
      expect(recognizeAuxiliary({ [REQUEST_CLASS_HEADER]: cls }, classifier), cls).toBeUndefined()
    }
    expect(recognizeAuxiliary({}, { system: 'You are Claude Code.', messages: [{ role: 'user', content: CLASSIFIER }] })).toBeUndefined()
    // The signature opens a block: mentioned in the middle of a prompt it is not one.
    expect(recognizeAuxiliary({}, { system: `Review this prompt: ${CLASSIFIER}`, messages: [] })).toBeUndefined()
  })

  it('reads the system prompt of every wire format and names the unknown declared kind `other`', () => {
    expect(recognizeAuxiliary({}, { messages: [{ role: 'system', content: TITLE }, { role: 'user', content: 'hi' }] })?.kind).toBe('title')
    expect(recognizeAuxiliary({}, { instructions: SUMMARY, input: 'tool calls' })?.kind).toBe('summary')
    expect(recognizeAuxiliary({}, { input: [{ role: 'developer', content: [{ type: 'input_text', text: TITLE }] }] })?.kind).toBe('title')
    expect(recognizeAuxiliary(aux, { messages: [{ role: 'user', content: 'quota check' }] })).toEqual({ kind: 'other', via: 'header' })
    for (const body of [undefined, null, 'text', {}, { messages: 'x' }, { messages: [null], system: [null] }]) {
      expect(recognizeAuxiliary({}, body)).toBeUndefined()
    }
  })

  it('has one reading of the filter', () => {
    const records = [{}, { auxiliary: 'classifier' as const }, { auxiliary: 'title' as const }, { auxiliary: 'title' as const }]
    expect(['all', 'only', 'exclude', 'classifier', 'title', 'summary'].map(f => records.filter(r => matchesAuxiliary(r, f)).length)).toEqual([4, 3, 1, 1, 2, 0])
    expect(countAuxiliary(records)).toEqual({ classifier: 1, title: 2 })
  })
})

describe('marking the request', () => {
  it('marks every record of the trace, the client call and Routerly own calls, and says how it was recognised', async () => {
    openTrace('t-aux', { routerId: 'r-aux' })
    openTrace('t-work', { routerId: 'r-aux' })
    const entries: TraceEntry[] = []
    const ctx = (traceId: string, original: unknown) => ({ traceId, original, req: { headers: {} }, emit: (e: TraceEntry) => entries.push(e) }) as unknown as ProxyContext
    const marked = ctx('t-aux', classifier)
    await auxiliaryIngress.run(marked)
    await auxiliaryIngress.run(ctx('t-work', { messages: [{ role: 'user', content: 'fix the bug' }] }))
    expect(marked.auxiliary).toBe('classifier')
    expect(getTraceAuxiliary('t-aux')).toBe('classifier')
    expect(getTraceAuxiliary('t-work')).toBeUndefined()
    expect(entries).toEqual([{ panel: 'router-request', message: 'request:auxiliary', details: { kind: 'classifier', via: 'signature' } }])
    expect(listInFlight().map(f => [f.traceId, f.auxiliary]).sort()).toEqual([['t-aux', 'classifier'], ['t-work', undefined]])

    const { closeTrace } = await import('../trace/store.js')
    closeTrace('t-aux'); closeTrace('t-work')
    const base = { routerId: 'r-aux', inputTokens: 1, outputTokens: 1, latencyMs: 1, outcome: 'success' as const, token: undefined }
    await trackUsage({ ...base, traceId: 't-aux', callType: 'completion' })
    await trackUsage({ ...base, traceId: 't-aux', callType: 'routing' })
    await trackUsage({ ...base, traceId: 't-work' })
    // A call without a trace id (guardrail judge, experiment judge) is told explicitly.
    await trackUsage({ ...base, callType: 'guardrail', auxiliary: 'classifier' })
    const records = (await readUsageRecords({})).filter(r => r.routerId === 'r-aux')
    expect(records.map(r => r.auxiliary)).toEqual(['classifier', 'classifier', undefined, 'classifier'])
    expect(groupTimeline(records, []).find(g => g.id === 't-aux')?.auxiliary).toBe('classifier')
    expect(groupTimeline(records, []).find(g => g.id === 't-work')).not.toHaveProperty('auxiliary')
  })
})

const model = (id: string, extra: Partial<ModelConfig> = {}): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'https://api.openai.com/v1', cost: { inputPerMillion: 1, outputPerMillion: 1 }, ...extra,
})

async function seed(models: ModelConfig[]): Promise<void> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  await writeConfig('connections', connections)
  await writeConfig('instances', instances)
}

describe('what the deciding models read', () => {
  const request = classifier as unknown as PolicyInput['request']

  it('the digest gives kind and size, never the text', () => {
    const digest = requestDigest(request, 'classifier')
    expect(digest).toMatch(/kind: classifier\): about \d{5} input tokens, max_tokens 64/)
    expect(digest).not.toContain('SECRET-TRANSCRIPT-LINE')
    expect(digest.length).toBeLessThan(300)
    expect(rankingState(request, [{ id: 'a', signals: [] }], 'classifier')).not.toContain('SECRET-TRANSCRIPT-LINE')
    // Work is read as before.
    expect(requestDigest(request)).toContain('SECRET-TRANSCRIPT-LINE')
  })

  it('the llm policy sends the digest, without system prompt or messages', async () => {
    await seed([model('router-model'), model('a'), model('b')])
    vi.mocked(llmChat).mockResolvedValue({ choices: [{ message: { content: '{"routing":[{"model":"a","point":1},{"model":"b","point":0}]}' } }] } as never)
    await llmPolicy({ request, candidates: [{ model: model('a') }, { model: model('b') }], config: { routingModelId: 'router-model' }, routerId: 'r', auxiliary: 'classifier' })
    const content = vi.mocked(llmChat).mock.calls[0]![0].messages[1]!.content as unknown as string | { text: string }[]
    const sent = typeof content === 'string' ? content : content.map(b => b.text).join('')
    expect(sent).toContain('Accessory request of a coding client (kind: classifier)')
    expect(sent).not.toContain('SECRET-TRANSCRIPT-LINE')
    expect(sent).not.toContain('security monitor')
    expect(sent.length).toBeLessThan(600)
  })

  it('semantic-intent abstains with the reason in the trace and embeds nothing', async () => {
    const entries: TraceEntry[] = []
    const out = await semanticIntentPolicy({
      request, candidates: [{ model: model('a') }, { model: model('b') }], routerId: 'r', auxiliary: 'classifier', emit: e => entries.push(e),
      config: { embedding_provider: 'openai', embedding_model: 'e', intents: { code: { examples: ['x'], candidate_models: ['a'] } } },
    })
    expect(out).toEqual({ routing: [{ model: 'a', point: 1 }, { model: 'b', point: 1 }] })
    expect(entries.map(e => [e.message, e.details])).toEqual([['policy:semantic-intent:abstained', { reason: 'accessory_request', kind: 'classifier' }]])
    expect(classifyIntent).not.toHaveBeenCalled()
  })

  it('the call-configuration policies that call a model abstain, the mechanical one still reads the real request', async () => {
    const chat = vi.fn(), decide = vi.fn()
    const config: CallConfig = {
      enabled: true, tiers: { low: { effort: 'low' }, high: { effort: 'high' } },
      policies: [{ type: 'llm', enabled: true, config: { model: 'a' } }, { type: 'decision', enabled: true, config: { model: 'd' } }, { type: 'tokens', enabled: true }],
    }
    const d = await decideCallConfig(request, config, 'router', { router: { id: 'r' } as RouterConfig, auxiliary: 'classifier', deps: { chat: chat as never, decide: decide as never } })
    expect(d.policies?.map(p => [p.type, p.status])).toEqual([['llm', 'skipped'], ['decision', 'skipped'], ['tokens', 'ok']])
    expect(d.policies![0]!.error).toContain('accessory request (classifier)')
    expect(d.signals.estimatedInputTokens).toBeGreaterThan(10_000)
    expect(chat).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
  })
})
