import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { RouterConfig, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { loadSecret } from '../auth/jwt.js'
import { encryptCredential, loadCredentialKey } from '../../lib/crypto-cred.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

// ROUT-1108: every lane that records a /v1/messages call feeds the conversation cache, the verbatim and OAuth
// forwards included. The whole server runs, from the bearer token to the usage file; the provider is
// tools/provider-mocks, whose `mock-cache` credential simulates the Anthropic prompt cache.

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

type Provider = 'anthropic' | 'anthropic-oauth' | 'openai-oauth'
const now = '2026-01-01T00:00:00Z'
const uid = (p: string) => `${p}-${randomUUID().slice(0, 8)}`
const model = (provider: Provider) => ({ id: `${provider}/${uid('m')}`, provider })

async function seed(models: ReturnType<typeof model>[]): Promise<RouterConfig> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models.map((m) => ({
    id: m.id, name: m.id, provider: m.provider, endpoint: mocks.url,
    ...(m.provider === 'openai-oauth' ? {} : { apiKey: 'mock-cache' }),
    cost: { inputPerMillion: 1, outputPerMillion: 2 },
  })))
  for (const m of models.filter((x) => x.provider === 'openai-oauth')) {
    connections.find((c) => c.id === `conn-${m.id}`)!.credentials = { oauthEnc: encryptCredential('mock-ok.mock.jwt') }
  }
  const id = uid('r')
  const router: RouterConfig = { id, name: id, tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [], models: [{ modelId: models[0]!.id }] }
  await writeConfig('connections', [...(await readConfig('connections')), ...connections])
  await writeConfig('instances', [...(await readConfig('instances')), ...instances])
  await writeConfig('routers', [...(await readConfig('routers')), router])
  return router
}

/** Moves the router to one model: the next call of the conversation is served by it. */
async function serveWith(router: RouterConfig, modelId: string): Promise<void> {
  await writeConfig('routers', (await readConfig('routers')).map((r) => (r.id === router.id ? { ...r, models: [{ modelId }] } : r)))
}

const SYSTEM = [{ type: 'text', text: 'You are a careful assistant. '.repeat(200), cache_control: { type: 'ephemeral' } }]
const first = (text: string) => ({ role: 'user', content: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] })

/** One turn on /v1/messages, awaited until its usage record is written. */
async function turn(router: RouterConfig, messages: unknown[], opts: { stream?: boolean; headers?: Record<string, string> } = {}): Promise<UsageRecord> {
  const ofRouter = async () => (await readConfig('usage')).filter((u) => u.routerId === router.id)
  const before = (await ofRouter()).length
  const res = await app.inject({
    method: 'POST', url: '/v1/messages',
    headers: { authorization: `Bearer ${router.tokens[0]!.token}`, ...opts.headers },
    payload: { model: 'any', max_tokens: 64, system: SYSTEM, messages, ...(opts.stream ? { stream: true } : {}) },
  })
  expect(res.statusCode).toBe(200)
  await vi.waitFor(async () => expect((await ofRouter()).length).toBeGreaterThan(before), { timeout: 5000 })
  return (await ofRouter()).at(-1)!
}

/** Claude Code sends a message as one marked block while it is the last one, and as a plain string afterwards. */
const history = (text: string, ...later: string[]) => [
  { role: 'user', content: text },
  ...later.flatMap((t) => [{ role: 'assistant', content: 'ok' }, { role: 'user', content: t }]),
]

describe.each(['anthropic', 'anthropic-oauth'] as const)('%s verbatim forward feeds the conversation cache (AC1)', (provider) => {
  it.each([false, true])('flags the turn that changes model, and the way back (stream=%s)', async (stream) => {
    const a = model(provider); const b = model(provider)
    const router = await seed([a, b])
    const task = uid('task')

    const one = await turn(router, [first(task)], { stream })
    expect(one.cacheSwitch).toBeUndefined()
    const cached = (one.cachedInputTokens ?? 0) + (one.cacheCreationInputTokens ?? 0)
    expect(cached).toBeGreaterThan(0)

    await serveWith(router, b.id)
    const two = await turn(router, history(task, 'second'), { stream })
    expect(two.cacheSwitch).toMatchObject({ fromModel: a.id, contextTokens: cached, reason: 'model_change' })
    expect(two.cacheSwitch!.rewrittenTokens).toBeGreaterThan(0)
    expect(two.cacheSwitch!.cost).toBeGreaterThan(0)

    const three = await turn(router, history(task, 'second', 'third'), { stream })
    expect(three.cacheSwitch).toBeUndefined()

    await serveWith(router, a.id)
    const four = await turn(router, history(task, 'second', 'third', 'fourth'), { stream })
    expect(four.cacheSwitch).toMatchObject({ fromModel: b.id })
  })

  it('x-routerly-conversation-id ties the turns, and another conversation is not flagged', async () => {
    const a = model(provider); const b = model(provider)
    const router = await seed([a, b])
    const headers = { 'x-routerly-conversation-id': uid('conv') }
    await turn(router, [first('x')], { headers })
    await serveWith(router, b.id)
    expect((await turn(router, [first('unrelated')], { headers: { 'x-routerly-conversation-id': uid('conv') } })).cacheSwitch).toBeUndefined()
    expect((await turn(router, history('x', 'y'), { headers })).cacheSwitch).toMatchObject({ fromModel: a.id })
  })
})

describe('through an orchestrator (AC1)', () => {
  it('flags the turn the orchestrator sends to a router with another model', async () => {
    const a = model('anthropic'); const b = model('anthropic')
    const one = await seed([a]); const two = await seed([b])
    const id = uid('o')
    const orchestrator: RouterConfig = { id, name: id, kind: 'orchestrator', tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [], models: [], candidates: [{ routerId: one.id }] }
    await writeConfig('routers', [...(await readConfig('routers')), orchestrator])
    const send = async (messages: unknown[], served: RouterConfig) => {
      const count = async () => (await readConfig('usage')).filter((u) => u.routerId === served.id && u.callType === 'completion')
      const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${orchestrator.tokens[0]!.token}` }, payload: { model: 'any', max_tokens: 64, system: SYSTEM, messages } })
      expect(res.statusCode).toBe(200)
      await vi.waitFor(async () => expect((await count()).length).toBe(1), { timeout: 5000 })
      return (await count())[0]!
    }
    const task = uid('task')
    await send([first(task)], one)
    await writeConfig('routers', (await readConfig('routers')).map((r) => (r.id === id ? { ...r, candidates: [{ routerId: two.id }] } : r)))
    expect((await send(history(task, 'second'), two)).cacheSwitch).toMatchObject({ fromModel: a.id })
  })
})

describe('openai-oauth forward feeds the conversation cache (AC1)', () => {
  it.each([false, true])('flags the turn that moves from Anthropic to it (stream=%s)', async (stream) => {
    const a = model('anthropic'); const b = model('openai-oauth')
    const router = await seed([a, b])
    const task = uid('task')
    await turn(router, [first(task)], { stream })
    await serveWith(router, b.id)
    expect((await turn(router, history(task, 'second'), { stream })).cacheSwitch).toMatchObject({ fromModel: a.id, reason: 'model_change' })
  })
})
