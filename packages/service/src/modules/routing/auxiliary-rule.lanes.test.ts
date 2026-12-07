import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { AuxiliaryRequestsConfig, RouterConfig, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { loadSecret } from '../auth/jwt.js'
import { loadCredentialKey } from '../../lib/crypto-cred.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

// ROUT-1221: accessory requests served by the router's rule, over the whole server, on both lanes, streaming and not.
// The provider is tools/provider-mocks (`mock-ok` answers, `mock-500` is a server that fails).

type Mocks = { url: string; close: () => Promise<void> }
let mocks: Mocks
let app: Awaited<ReturnType<typeof buildServer>>

beforeAll(async () => {
  const tool = new URL('../../../../../tools/provider-mocks/index.mjs', import.meta.url).href
  mocks = await ((await import(tool)) as { startMocks: () => Promise<Mocks> }).startMocks()
  await loadSecret()
  await loadCredentialKey()
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal', dashboardEnabled: false })
  app = await buildServer()
})
afterAll(async () => {
  await app.close()
  await mocks.close()
})

const now = '2026-01-01T00:00:00Z'
const uid = (p: string) => `${p}-${randomUUID().slice(0, 8)}`
const modelId = (p: string) => `anthropic/${uid(p)}`

async function seed(opts: { targets: string[]; dedicated: { id: string; key: string; endpoint?: string }[]; rule?: AuxiliaryRequestsConfig }): Promise<RouterConfig> {
  const all: { id: string; key: string; endpoint?: string }[] = [...opts.targets.map(id => ({ id, key: 'mock-ok' })), ...opts.dedicated]
  const { instances, connections } = splitModelsIntoInstancesConnections(all.map(m => ({
    id: m.id, name: m.id, provider: 'anthropic' as const, endpoint: m.endpoint ?? mocks.url, apiKey: m.key,
    cost: { inputPerMillion: 1, outputPerMillion: 2 },
  })))
  const id = uid('r')
  const router: RouterConfig = {
    id, name: id, tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [],
    models: opts.targets.map(modelId => ({ modelId })), policies: [{ type: 'cheapest', enabled: true }],
    ...(opts.rule ? { auxiliaryRequests: opts.rule } : {}),
  }
  await writeConfig('connections', [...(await readConfig('connections')), ...connections])
  await writeConfig('instances', [...(await readConfig('instances')), ...instances])
  await writeConfig('routers', [...(await readConfig('routers')), router])
  return router
}

const CLASSIFIER = 'You are a security monitor for autonomous AI coding agents.\n\n## Context\n(shortened)'
const TOOL = { name: 'Bash', description: 'run', input_schema: { type: 'object' } }

type Lane = 'messages' | 'chat'
async function ask(router: RouterConfig, lane: Lane, stream: boolean, work = false): Promise<{ status: number; body: any; record: UsageRecord }> {
  const answers = async () => (await readConfig('usage')).filter(u => u.routerId === router.id && u.callType === 'completion')
  const before = (await answers()).length
  const headers = { authorization: `Bearer ${router.tokens[0]!.token}`, ...(work ? { 'x-claude-code-request-class': 'main' } : { 'x-claude-code-request-class': 'auxiliary' }) }
  const payload = lane === 'messages'
    ? { model: 'claude-sonnet-5-5', max_tokens: 64, stream, system: [{ type: 'text', text: CLASSIFIER }], messages: [{ role: 'user', content: 'rm -rf build' }], ...(work ? { tools: [TOOL] } : {}) }
    : { model: 'claude-sonnet-5-5', max_tokens: 64, stream, messages: [{ role: 'system', content: CLASSIFIER }, { role: 'user', content: 'rm -rf build' }], ...(work ? { tools: [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object' } } }] } : {}) }
  const res = await app.inject({ method: 'POST', url: lane === 'messages' ? '/v1/messages' : '/v1/chat/completions', headers, payload })
  await vi.waitFor(async () => expect((await answers()).length).toBeGreaterThan(before), { timeout: 5000 })
  const record = (await answers()).at(-1)!
  return { status: res.statusCode, body: stream ? res.body : res.json(), record }
}
const traced = (r: UsageRecord, message: string) => r.trace?.find(t => t.message === message)

describe('served by the rule, on both lanes, streaming and not', () => {
  it.each([['messages', false], ['messages', true], ['chat', false], ['chat', true]] as [Lane, boolean][])('%s, stream=%s: the dedicated model answers, no model of routing is called', async (lane, stream) => {
    const target = modelId('target'); const dedicated = modelId('dedicated')
    const router = await seed({ targets: [target], dedicated: [{ id: dedicated, key: 'mock-ok' }], rule: { enabled: true, serveWith: 'models', modelIds: [dedicated] } })
    const { status, body, record } = await ask(router, lane, stream)
    expect(status).toBe(200)
    if (stream) expect(String(body)).toContain('Hello')
    else expect(JSON.stringify(body)).toContain('provider mock')
    expect(record.modelId).toBe(dedicated)
    expect(record.auxiliary).toBe('classifier')
    expect(traced(record, 'router:result')?.details).toMatchObject({ note: 'auxiliary_request', auxiliary: 'classifier', mode: 'models', served: 'dedicated' })
    expect(traced(record, 'router:auxiliary')?.details).toMatchObject({ served: dedicated })
    const calls = (await readConfig('usage')).filter(u => u.routerId === router.id)
    expect(calls.every(c => c.callType === 'completion')).toBe(true)
  })

  it('the dedicated model fails (5xx): the reserve answers, the next dedicated model, then the targets', async () => {
    const target = modelId('target'); const bad = modelId('bad'); const good = modelId('good')
    const router = await seed({ targets: [target], dedicated: [{ id: bad, key: 'mock-500' }, { id: good, key: 'mock-ok' }], rule: { enabled: true, serveWith: 'models', modelIds: [bad, good] } })
    for (const [lane, stream] of [['messages', false], ['chat', true]] as [Lane, boolean][]) {
      const { status, record } = await ask(router, lane, stream)
      expect(status).toBe(200)
      expect(record.modelId).toBe(good)
    }
  })

  it('the provider of the first dedicated model is not reachable: the reserve answers', async () => {
    const target = modelId('target'); const down = modelId('down'); const good = modelId('good')
    const router = await seed({ targets: [target], dedicated: [{ id: down, key: 'mock-ok', endpoint: 'http://127.0.0.1:1' }, { id: good, key: 'mock-ok' }], rule: { enabled: true, serveWith: 'models', modelIds: [down, good] } })
    for (const [lane, stream] of [['messages', false], ['chat', false]] as [Lane, boolean][]) {
      const { status, record } = await ask(router, lane, stream)
      expect(status).toBe(200)
      expect(record.modelId).toBe(good)
    }
  })

  it('every dedicated model fails: the model of the client answers, never a model of routing', async () => {
    const target = modelId('target'); const bad = modelId('bad')
    const router = await seed({ targets: [target], dedicated: [{ id: bad, key: 'mock-500' }], rule: { enabled: true, serveWith: 'models', modelIds: [bad] } })
    const { status, record } = await ask(router, 'messages', false)
    expect(status).toBe(200)
    expect(record.modelId).toBe(target)
  })

  it('client-model: the model asked, found by its name without the connection', async () => {
    const asked = 'anthropic/claude-sonnet-5-5'
    const { instances, connections } = splitModelsIntoInstancesConnections([{ id: asked, name: asked, provider: 'anthropic' as const, endpoint: mocks.url, apiKey: 'mock-ok', cost: { inputPerMillion: 9, outputPerMillion: 9 } }])
    const other = modelId('cheap')
    const router = await seed({ targets: [other], dedicated: [], rule: { enabled: true, serveWith: 'client-model' } })
    await writeConfig('connections', [...(await readConfig('connections')).filter(c => !connections.some(n => n.id === c.id)), ...connections])
    await writeConfig('instances', [...(await readConfig('instances')).filter(i => !instances.some(n => n.id === i.id)), ...instances])
    await writeConfig('routers', (await readConfig('routers')).map(r => (r.id === router.id ? { ...r, models: [{ modelId: other }, { modelId: asked }] } : r)))
    const { status, record } = await ask(router, 'messages', false)
    expect(status).toBe(200)
    expect(record.modelId).toBe(asked) // dearer than `cheapest` would choose
    expect(traced(record, 'router:result')?.details).toMatchObject({ served: 'client' })
  })
})

describe('what the rule does not touch', () => {
  it('a request of work (tools, class main) on the same router is routed as before', async () => {
    const target = modelId('target'); const dedicated = modelId('dedicated')
    const router = await seed({ targets: [target], dedicated: [{ id: dedicated, key: 'mock-ok' }], rule: { enabled: true, serveWith: 'models', modelIds: [dedicated] } })
    const { record } = await ask(router, 'messages', false, true)
    expect(record.modelId).toBe(target)
    expect(record.auxiliary).toBeUndefined()
    expect(traced(record, 'router:auxiliary')).toBeUndefined()
  })

  it('the rule off, or absent: an accessory request is routed as before', async () => {
    const target = modelId('target'); const dedicated = modelId('dedicated')
    for (const rule of [undefined, { enabled: false, serveWith: 'models' as const, modelIds: [dedicated] }]) {
      const router = await seed({ targets: [target], dedicated: [{ id: dedicated, key: 'mock-ok' }], ...(rule ? { rule } : {}) })
      const { record } = await ask(router, 'chat', false)
      expect(record.modelId).toBe(target)
      expect(record.auxiliary).toBe('classifier')
      expect(traced(record, 'router:auxiliary')).toBeUndefined()
    }
  })
})
