import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { RouterConfig, RoutingPolicy, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { loadSecret } from '../auth/jwt.js'
import { loadCredentialKey } from '../../lib/crypto-cred.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'
import { conversationCacheWritten, resetConversationCache } from './conversationCache.js'

// ROUT-1214: inertia in `always` mode over the whole server: /v1/messages, streaming, tool rounds, the usage file. The provider is
// tools/provider-mocks (`mock-cache` simulates the Anthropic prompt cache, `mock-500` is a server that fails).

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
const P = (type: RoutingPolicy['type'], config?: Record<string, unknown>): RoutingPolicy => ({ type, enabled: true, ...(config ? { config } : {}) })
const ALWAYS = P('inertia', { mode: 'always' })
// `held` is the dear model (the conversation starts on it), `cheap` the one `cheapest` would pick for a new conversation.
const priced = (id: string, price: number) => ({ id: `anthropic/${uid(id)}`, price })

async function seed(models: { id: string; price: number }[], policies: RoutingPolicy[], extra: Partial<RouterConfig> = {}): Promise<RouterConfig> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models.map(m => ({
    id: m.id, name: m.id, provider: 'anthropic' as const, endpoint: mocks.url, apiKey: 'mock-cache',
    cost: { inputPerMillion: m.price, outputPerMillion: m.price * 2, cachePerMillion: m.price / 10, cacheWritePerMillion: m.price * 1.25 },
  })))
  const id = uid('r')
  // The conversation starts with the first model only: the others join after its first turn.
  const router: RouterConfig = { id, name: id, tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [], models: [{ modelId: models[0]!.id }], policies, ...extra }
  await writeConfig('connections', [...(await readConfig('connections')), ...connections])
  await writeConfig('instances', [...(await readConfig('instances')), ...instances])
  await writeConfig('routers', [...(await readConfig('routers')), router])
  return router
}
const setModels = async (router: RouterConfig, models: RouterConfig['models']): Promise<void> =>
  writeConfig('routers', (await readConfig('routers')).map(r => (r.id === router.id ? { ...r, models } : r)))
const setApiKey = async (modelId: string, apiKey: string): Promise<void> =>
  writeConfig('connections', (await readConfig('connections')).map(c => (c.id === `conn-${modelId}` ? { ...c, credentials: { ...c.credentials, apiKey } } : c)))

const SYSTEM = [{ type: 'text', text: 'You are a careful assistant. '.repeat(200), cache_control: { type: 'ephemeral' } }]
const asked = (n: number) => ({ role: 'user', content: `task ${n}` })
/** The conversation up to task `n`: each earlier task with its tool round and answer. `toolRound` adds the tool round of task n itself. */
function history(n: number, toolRound = false): unknown[] {
  const done = Array.from({ length: n - 1 }, (_, j) => [
    asked(j + 1),
    { role: 'assistant', content: [{ type: 'tool_use', id: `tu${j}`, name: 'search', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${j}`, content: 'result' }] },
    { role: 'assistant', content: 'ok' },
  ]).flat()
  return [...done, asked(n), ...(toolRound ? [
    { role: 'assistant', content: [{ type: 'tool_use', id: `tu${n}`, name: 'search', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${n}`, content: 'result' }] },
  ] : [])]
}

/** One call on /v1/messages (streaming), awaited until its usage record is written; the record of the answer. */
async function call(router: RouterConfig, conv: string, messages: unknown[], system: unknown[] = SYSTEM): Promise<UsageRecord> {
  const answers = async () => (await readConfig('usage')).filter(u => u.routerId === router.id && u.callType === 'completion' && u.outcome === 'success')
  const before = (await answers()).length
  const res = await app.inject({
    method: 'POST', url: '/v1/messages',
    headers: { authorization: `Bearer ${router.tokens[0]!.token}`, 'x-routerly-conversation-id': conv },
    payload: { model: 'any', max_tokens: 64, system, messages, stream: true, tools: [{ name: 'search', description: 's', input_schema: { type: 'object' } }] },
  })
  expect(res.statusCode).toBe(200)
  await vi.waitFor(async () => expect((await answers()).length).toBeGreaterThan(before), { timeout: 5000 })
  return (await answers()).at(-1)!
}

describe('20 turns on /v1/messages, streaming, with tool rounds', () => {
  it.each([true, false])('stay on the model that started the conversation (keepModelInToolLoop=%s)', async (keep) => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [ALWAYS, P('cheapest')], { keepModelInToolLoop: keep })
    const conv = uid('conv')
    expect((await call(router, conv, history(1))).modelId).toBe(dear.id)
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    for (let n = 2; n <= 20; n++) {
      const rec = await call(router, conv, history(n))
      expect(rec.modelId, `turn ${n}`).toBe(dear.id)
      expect(rec.cacheSwitch, `turn ${n}`).toBeUndefined()
      if (n % 4 === 0) expect((await call(router, conv, history(n, true))).modelId, `tool round of turn ${n}`).toBe(dear.id)
    }
  }, 60_000)

  it('without always the same conversation moves to the cheaper model (control)', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [P('inertia'), P('cheapest')])
    const conv = uid('conv')
    await call(router, conv, history(1))
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    expect((await call(router, conv, history(2))).modelId).toBe(cheap.id)
  })
})

describe('the held model fails or hits a limit', () => {
  it('an upstream error serves the reserve, the record says so, and the next turns stay on the reserve', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [ALWAYS, P('cheapest')])
    const conv = uid('conv')
    await call(router, conv, history(1))
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    await call(router, conv, history(2))
    await setApiKey(dear.id, 'mock-500')
    const failed = await call(router, conv, history(3))
    expect(failed.modelId).toBe(cheap.id)
    expect(failed.cacheSwitch).toMatchObject({ fromModel: dear.id, pinReleased: 'upstream_failed' })
    await setApiKey(dear.id, 'mock-cache') // the held model is back, the conversation does not return to it
    for (let n = 4; n <= 8; n++) {
      const rec = await call(router, conv, history(n))
      expect(rec.modelId, `turn ${n}`).toBe(cheap.id)
      expect(rec.cacheSwitch, `turn ${n}`).toBeUndefined()
    }
  }, 60_000)

  it('a limit on the held model serves the reserve with the release in the record, and the next turns stay on it', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [ALWAYS, P('cheapest')])
    const conv = uid('conv')
    await call(router, conv, history(1))
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    await call(router, conv, history(2))
    await setModels(router, [{ modelId: dear.id, limits: [{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 1 }] }, { modelId: cheap.id }])
    const limited = await call(router, conv, history(3))
    expect(limited.modelId).toBe(cheap.id)
    expect(limited.cacheSwitch).toMatchObject({ fromModel: dear.id, pinReleased: 'limit' })
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    for (let n = 4; n <= 8; n++) expect((await call(router, conv, history(n))).modelId, `turn ${n}`).toBe(cheap.id)
  }, 60_000)
})

describe('the state on disk', () => {
  const slots = async (router: RouterConfig): Promise<string[]> => {
    await conversationCacheWritten()
    const raw = await readFile(CONFIG_PATHS.conversationCache, 'utf-8').catch(() => '{}')
    return Object.keys(JSON.parse(raw) as Record<string, unknown>).filter(k => k.startsWith(`${router.id}:`))
  }

  it('with inertia always the file holds the conversation and the hold survives a restart', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [ALWAYS, P('cheapest')])
    const conv = uid('conv')
    await call(router, conv, history(1))
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    expect((await call(router, conv, history(2))).modelId).toBe(dear.id)
    expect(await slots(router)).toHaveLength(1)
    resetConversationCache() // the service restarts: the memory is read back from the file
    expect((await call(router, conv, history(3))).modelId).toBe(dear.id)
  }, 60_000)

  it('a router that does not use inertia writes nothing', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [P('cheapest')])
    await call(router, uid('conv'), history(1))
    expect(await slots(router)).toEqual([])
  })
})

// ROUT-1053: `savings` over the whole server. The cache counters come from the provider's answer, so a client that marks no
// cache breakpoint leaves nothing in cache and the policy abstains.
describe('inertia savings with the provider cache counters', () => {
  const SAVINGS = P('inertia', { mode: 'savings' })
  type Point = { model: string; point: number; detail: Record<string, unknown> }
  const inertiaOf = (rec: UsageRecord): Point[] =>
    (rec.trace?.find(t => t.message === 'policy:result:inertia')?.details as { routing: Point[] }).routing

  it('a cheaper model that does not repay the rewrite is passed over; the trace has age, duration and rewrite cost', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 2)
    const router = await seed([dear, cheap], [SAVINGS, P('cheapest')])
    const conv = uid('conv')
    const first = await call(router, conv, history(1))
    expect((first.cachedInputTokens ?? 0) + (first.cacheCreationInputTokens ?? 0)).toBeGreaterThan(0)
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    const rec = await call(router, conv, history(2))
    expect(rec.modelId).toBe(dear.id)
    const points = inertiaOf(rec)
    expect(points.find(p => p.model === dear.id)!.detail).toMatchObject({ cachedModel: dear.id, ttlSeconds: 300 })
    expect(points.find(p => p.model === dear.id)!.detail.cacheAgeSeconds).toEqual(expect.any(Number))
    expect(points.find(p => p.model === cheap.id)!.detail).toMatchObject({ switchWorthwhile: false, rewriteCost: expect.any(Number) })
  }, 60_000)

  // At full strength a switch that repays the rewrite cancels the advantage of staying: the next policy decides (with and without mode).
  it.each([{ mode: 'savings' }, {}])('a cheaper model that repays the rewrite at full strength serves the next task (%o)', async (mode) => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 0.4)
    const router = await seed([dear, cheap], [P('inertia', { ...mode, fullStrengthTokens: 1000, expectedCalls: 100 }), P('cheapest')])
    const conv = uid('conv')
    expect((await call(router, conv, history(1))).modelId).toBe(dear.id)
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    const rec = await call(router, conv, history(2))
    expect(rec.modelId).toBe(cheap.id)
    const points = inertiaOf(rec)
    expect(points.find(p => p.model === dear.id)).toMatchObject({ point: 0.5, detail: { cachedModel: dear.id, strength: 1, unpaidRewrite: 0 } })
    expect(points.find(p => p.model === cheap.id)).toMatchObject({ point: 0.5, detail: { switchWorthwhile: true, unpaidRewrite: 0 } })
  }, 60_000)

  it('without a cache breakpoint the provider caches nothing: no advantage, the cheaper model serves', async () => {
    const dear = priced('dear', 4); const cheap = priced('cheap', 2)
    const router = await seed([dear, cheap], [SAVINGS, P('cheapest')])
    const conv = uid('conv')
    const plain = [{ type: 'text', text: SYSTEM[0]!.text }]
    const first = await call(router, conv, history(1), plain)
    expect((first.cachedInputTokens ?? 0) + (first.cacheCreationInputTokens ?? 0)).toBe(0)
    await setModels(router, [{ modelId: dear.id }, { modelId: cheap.id }])
    const rec = await call(router, conv, history(2), plain)
    expect(rec.modelId).toBe(cheap.id)
    expect(inertiaOf(rec).every(p => p.detail.reason === 'no_cache')).toBe(true)
  }, 60_000)
})
