import { randomUUID } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { ExperimentConfig, Limit, RouterConfig, SpendGroupConfig, UsageRecord } from '@routerly/shared'
import { buildServer } from '../../server.js'
import { readConfig, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { encryptCredential, loadCredentialKey } from '../../lib/crypto-cred.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

// ROUT-948: the lanes that forward a call themselves (Anthropic verbatim, API key and OAuth, and openai-oauth) record
// it under the router that served it. The whole server runs, from the bearer token to the usage file; the provider is
// tools/provider-mocks, reached over HTTP.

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

type Provider = 'anthropic' | 'anthropic-oauth' | 'openai-oauth' | 'ollama-cloud'
interface Seeded { id: string; provider: Provider; mode?: string; price?: number; endpoint?: string }

const now = '2026-01-01T00:00:00Z'
const uid = (p: string) => `${p}-${randomUUID().slice(0, 8)}`
const model = (provider: Provider, extra: Partial<Seeded> = {}): Seeded => ({ id: `${provider}/${uid('m')}`, provider, ...extra })
const router = (models: Seeded[], extra: Partial<RouterConfig> = {}): RouterConfig => {
  const id = uid('r')
  return { id, name: id, tokens: [{ id: `tok-${id}`, token: `t-${id}`, createdAt: now }], members: [], models: models.map((m) => ({ modelId: m.id })), ...extra }
}
const orchestratorOf = (candidates: RouterConfig[], extra: Partial<RouterConfig> = {}): RouterConfig =>
  router([], { kind: 'orchestrator', candidates: candidates.map((c) => ({ routerId: c.id })), ...extra })

async function seed(routers: RouterConfig[], models: Seeded[]): Promise<void> {
  const { instances, connections } = splitModelsIntoInstancesConnections(models.map((m) => ({
    id: m.id, name: m.id, provider: m.provider,
    endpoint: m.endpoint ?? (m.provider === 'ollama-cloud' ? `${mocks.url}/v1` : mocks.url),
    ...(m.provider === 'openai-oauth' ? {} : { apiKey: m.mode ?? 'mock-ok' }),
    cost: { inputPerMillion: m.price ?? 1, outputPerMillion: 2 },
  })))
  for (const m of models.filter((x) => x.provider === 'openai-oauth')) {
    connections.find((c) => c.id === `conn-${m.id}`)!.credentials = { oauthEnc: encryptCredential(`${m.mode ?? 'mock-ok'}.mock.jwt`) }
  }
  await writeConfig('connections', [...(await readConfig('connections')), ...connections])
  await writeConfig('instances', [...(await readConfig('instances')), ...instances])
  await writeConfig('routers', [...(await readConfig('routers')), ...routers])
}

const ofRouters = async (...routers: RouterConfig[]): Promise<UsageRecord[]> => {
  const ids = new Set(routers.map((r) => r.id))
  return (await readConfig('usage')).filter((r) => ids.has(r.routerId))
}
/** Waits for `count` records of these routers, then a little more so that an unwanted extra one would show. */
async function records(count: number, ...routers: RouterConfig[]): Promise<UsageRecord[]> {
  await vi.waitFor(async () => expect((await ofRouters(...routers)).length).toBeGreaterThanOrEqual(count), { timeout: 5000 })
  await new Promise((r) => setTimeout(r, 50))
  const found = await ofRouters(...routers)
  expect(found).toHaveLength(count)
  return found
}

type Lane = '/v1/messages' | '/v1/chat/completions' | '/v1/responses'
const payload = (lane: Lane, stream: boolean, text: string) => ({
  model: 'any', ...(stream ? { stream: true } : {}),
  ...(lane === '/v1/responses' ? { input: text } : { messages: [{ role: 'user', content: text }] }),
  ...(lane === '/v1/messages' ? { max_tokens: 64 } : {}),
})
const call = (r: { tokens: RouterConfig['tokens'] }, opts: { lane?: Lane; stream?: boolean; text?: string; body?: object; headers?: Record<string, string> } = {}) => {
  const lane = opts.lane ?? '/v1/messages'
  return app.inject({
    method: 'POST', url: lane, headers: { authorization: `Bearer ${r.tokens[0]!.token}`, ...opts.headers },
    payload: { ...payload(lane, opts.stream ?? false, opts.text ?? 'hi'), ...opts.body },
  })
}

describe.each(['anthropic', 'anthropic-oauth'] as const)('%s verbatim through an orchestrator (AC1, AC2)', (provider) => {
  it.each([false, true])('records one completion on the candidate, under the orchestrator (stream=%s)', async (stream) => {
    const m = model(provider)
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])

    const res = await call(o, { stream })

    expect(res.statusCode).toBe(200)
    const [rec] = await records(1, a, o)
    expect(rec).toMatchObject({
      routerId: a.id, orchestratorId: o.id, tokenId: o.tokens[0]!.id, modelId: m.id,
      callType: 'completion', outcome: 'success', inputTokens: 7, outputTokens: 5,
    })
    expect(rec!.cost).toBeGreaterThan(0)
  })
})

describe('failures keep the attribution (AC3)', () => {
  // A transient upstream status exhausts the candidates: the client gets a retriable answer (ROUT-1002).
  it.each([['mock-500', 503, 500], ['mock-503', 503, 503], ['mock-429', 429, 429]] as const)('upstream %s is recorded on the candidate with its HTTP status (ROUT-1098)', async (mode, status, errorStatus) => {
    const m = model('anthropic', { mode })
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])

    expect((await call(o)).statusCode).toBe(status)

    const [rec] = await records(1, a, o)
    expect(rec).toMatchObject({ routerId: a.id, orchestratorId: o.id, tokenId: o.tokens[0]!.id, outcome: 'error', errorStatus })
  })

  it('an unreachable provider is recorded on the candidate', async () => {
    const closed = createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const endpoint = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`
    await new Promise((r) => closed.close(r))
    const m = model('anthropic-oauth', { endpoint })
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])

    expect((await call(o)).statusCode).toBe(503)

    const [rec] = await records(1, a, o)
    expect(rec).toMatchObject({ routerId: a.id, orchestratorId: o.id, outcome: 'error' })
  })

  it('the last model of a candidate failing: the next candidate router answers (ROUT-1002)', async () => {
    const bad = model('anthropic', { mode: 'mock-500' }); const good = model('anthropic')
    const a = router([bad]); const b = router([good]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [bad, good])

    expect((await call(o)).statusCode).toBe(200)

    const found = await records(2, a, b, o)
    expect(found.map((r) => [r.modelId, r.outcome, r.routerId])).toEqual([
      [bad.id, 'error', a.id],
      [good.id, 'success', b.id],
    ])
  })

  it('two models of the candidate, the first failing: both records are on the candidate', async () => {
    const bad = model('anthropic', { mode: 'mock-500', price: 0.1 }); const good = model('anthropic', { price: 5 })
    const a = router([bad, good], { policies: [{ type: 'cheapest', enabled: true, config: {} }] }); const o = orchestratorOf([a])
    await seed([a, o], [bad, good])

    expect((await call(o)).statusCode).toBe(200)

    const found = await records(2, a, o)
    expect(found.map((r) => [r.modelId, r.outcome, r.routerId, r.orchestratorId])).toEqual([
      [bad.id, 'error', a.id, o.id],
      [good.id, 'success', a.id, o.id],
    ])
  })

  it('a client that leaves mid-stream leaves a record marked clientAborted, with the same attribution', async () => {
    const hanging = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7,"output_tokens":1}}}\n\n')
    })
    await new Promise<void>((r) => hanging.listen(0, '127.0.0.1', r))
    const m = model('anthropic', { endpoint: `http://127.0.0.1:${(hanging.address() as AddressInfo).port}` })
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])
    const live = await buildServer()
    const address = await live.listen({ port: 0, host: '127.0.0.1' })
    try {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(`${address}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${o.tokens[0]!.token}`, 'content-type': 'application/json' } }, (res) => {
          res.once('data', () => { req.destroy(); resolve() })
        })
        req.on('error', reject)
        req.end(JSON.stringify(payload('/v1/messages', true, 'hi')))
      })
      const [rec] = await records(1, a, o)
      expect(rec).toMatchObject({ routerId: a.id, orchestratorId: o.id, clientAborted: true })
    } finally {
      hanging.closeAllConnections()
      hanging.close()
      await live.close()
    }
  })
})

describe('openai-oauth through an orchestrator (AC4)', () => {
  const lanes: Lane[] = ['/v1/chat/completions', '/v1/responses', '/v1/messages']
  it.each(lanes.flatMap((lane) => [[lane, false], [lane, true]] as const))('%s stream=%s records the candidate and the orchestrator', async (lane, stream) => {
    const m = model('openai-oauth')
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])

    const res = await call(o, { lane, stream })

    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('Hello')
    const [rec] = await records(1, a, o)
    expect(rec).toMatchObject({ routerId: a.id, orchestratorId: o.id, tokenId: o.tokens[0]!.id, outcome: 'success', inputTokens: 7, outputTokens: 5 })
  })

  it('a candidate that fails before answering leaves nothing of itself on the next one', async () => {
    const bad = model('openai-oauth', { mode: 'mock-500' }); const good = model('openai-oauth')
    const a = router([bad]); const b = router([good]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [bad, good])

    expect((await call(o, { lane: '/v1/chat/completions' })).statusCode).toBe(200)

    const found = await records(2, a, b, o)
    expect(found.map((r) => [r.routerId, r.orchestratorId, r.outcome])).toEqual([[a.id, o.id, 'error'], [b.id, o.id, 'success']])
  })
})

describe('limits count the forwarded calls (AC5)', () => {
  const oneCall: Limit[] = [{ metric: 'calls', windowType: 'period', period: 'daily', value: 1 }]
  async function twoCalls(a: RouterConfig, b: RouterConfig, o: RouterConfig) {
    expect((await call(o)).statusCode).toBe(200)
    await records(1, a, b, o)
    expect((await call(o)).statusCode).toBe(200)
    await vi.waitFor(async () => expect((await ofRouters(b)).filter((r) => r.outcome === 'success')).toHaveLength(1), { timeout: 5000 })
    expect((await ofRouters(a)).filter((r) => r.outcome === 'success')).toHaveLength(1)
  }
  const pair = () => ({ ma: model('anthropic'), mb: model('anthropic-oauth') })

  it('the ranking of the orchestrator: with fairness, the candidate that just served goes second', async () => {
    const { ma, mb } = pair()
    const a = router([ma]); const b = router([mb]); const o = orchestratorOf([a, b], { policies: [{ type: 'fairness', enabled: true }] })
    await seed([a, b, o], [ma, mb])
    expect((await call(o)).statusCode).toBe(200)
    expect((await records(1, a, b, o))[0]!.routerId).toBe(a.id)
    expect((await call(o)).statusCode).toBe(200)
    expect((await records(2, a, b, o))[1]!.routerId).toBe(b.id)
  })

  it('the candidate limit of the orchestrator', async () => {
    const { ma, mb } = pair()
    const a = router([ma]); const b = router([mb])
    const o = orchestratorOf([], { candidates: [{ routerId: a.id, limits: oneCall }, { routerId: b.id }] })
    await seed([a, b, o], [ma, mb])
    await twoCalls(a, b, o)
  })

  it('the model limit of the candidate router', async () => {
    const { ma, mb } = pair()
    const a = router([ma], { models: [{ modelId: ma.id, limits: oneCall }] }); const b = router([mb]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [ma, mb])
    await twoCalls(a, b, o)
  })

  it('the spend group of the candidate router', async () => {
    const { ma, mb } = pair()
    const a = router([ma]); const b = router([mb]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [ma, mb])
    const group: SpendGroupConfig = { id: uid('g'), name: uid('team'), routerIds: [a.id], limits: oneCall, createdAt: now }
    await writeConfig('spendGroups', [group])
    try { await twoCalls(a, b, o) } finally { await writeConfig('spendGroups', []) }
  })
})

describe('the forwarded record carries what the adapter record carries (AC6)', () => {
  const attribution = ({ orchestratorId, tokenId, sessionId, endUserId, tags, experimentId, experimentVariantId }: UsageRecord) =>
    ({ orchestratorId, tokenId, sessionId, endUserId, tags, experimentId, experimentVariantId })

  it('conversation id, end user, token tags and experiment, on every lane that forwards', async () => {
    const verbatim = model('anthropic'); const codex = model('openai-oauth'); const adapter = model('ollama-cloud')
    const seen: UsageRecord[] = []
    for (const m of [verbatim, codex, adapter]) {
      const a = router([m]); const o = orchestratorOf([a])
      const experiment: ExperimentConfig = {
        id: 'exp-948', name: 'exp-948', rotation: 'round-robin', createdAt: now,
        variants: [{ id: 'var-948', routerId: o.id }],
        tokens: [{ id: 'tok-exp', token: `t-${uid('exp')}`, createdAt: now, tags: { team: 'blue' } }],
      }
      await seed([a, o], [m])
      await writeConfig('experiments', [experiment])
      const res = await call(experiment, { body: { user: 'end-user-1' }, headers: { 'x-routerly-conversation-id': 'conv-1' } })
      expect(res.statusCode).toBe(200)
      const [rec] = await records(1, a, o)
      expect(rec!.routerId).toBe(a.id)
      expect(rec!.orchestratorId).toBe(o.id)
      seen.push(rec!)
    }
    await writeConfig('experiments', [])
    const expected = { tokenId: 'tok-exp', sessionId: 'conv-1', endUserId: 'end-user-1', tags: { team: 'blue' }, experimentId: 'exp-948', experimentVariantId: 'var-948' }
    for (const rec of seen) expect(attribution(rec)).toEqual({ ...expected, orchestratorId: rec.orchestratorId })
  })

  it('nothing is invented when the call carries none of it', async () => {
    const m = model('anthropic')
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])
    await call(o)
    const [rec] = await records(1, a, o)
    for (const key of ['sessionId', 'endUserId', 'tags', 'experimentId', 'experimentVariantId', 'guardrailTriggered', 'piiRedacted', 'routedBy']) {
      expect(rec).not.toHaveProperty(key)
    }
  })
})

describe('what does not change (AC7)', () => {
  it.each([false, true])('a direct call to the router has no orchestrator, and the answer is the provider bytes (stream=%s)', async (stream) => {
    const m = model('anthropic')
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])
    const direct = await call(a, { stream })
    const through = await call(o, { stream })
    expect(direct.body).toContain('Hello')
    if (stream) expect(direct.body).toContain('event: message_stop')
    // The mock gives every answer its own id: apart from it the two answers are the same bytes.
    const withoutId = (body: string) => body.replace(/msg_[0-9a-f-]+/g, 'msg_x')
    expect(withoutId(through.body)).toBe(withoutId(direct.body))
    const found = await records(2, a, o)
    expect(found[0]).toMatchObject({ routerId: a.id, tokenId: a.tokens[0]!.id })
    expect(found[0]).not.toHaveProperty('orchestratorId')
    expect(found[1]).toMatchObject({ routerId: a.id, orchestratorId: o.id })
  })

  it('reversible PII still fails closed on the verbatim lane and the next candidate answers, under its own name', async () => {
    const ma = model('anthropic'); const mb = model('anthropic')
    const a = router([ma], { securityEnabled: true, pii: { policies: [{ target: 'request', entities: ['EMAIL'], mode: 'reversible' }] } })
    const b = router([mb]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [ma, mb])
    expect((await call(o, { text: 'write to ada@example.com' })).statusCode).toBe(200)
    const [rec] = await records(1, a, b, o)
    expect(rec).toMatchObject({ routerId: b.id, orchestratorId: o.id })
    expect(rec).not.toHaveProperty('piiRedacted')
  })

  it('redaction of the candidate is on its forwarded record', async () => {
    const m = model('anthropic')
    const a = router([m], { securityEnabled: true, pii: { policies: [{ target: 'request', entities: ['EMAIL'] }] } }); const o = orchestratorOf([a])
    await seed([a, o], [m])
    await call(o, { text: 'write to ada@example.com' })
    const [rec] = await records(1, a, o)
    expect(rec).toMatchObject({ routerId: a.id, orchestratorId: o.id, piiRedacted: ['EMAIL'] })
  })
})

describe('who can read the record (AC8)', () => {
  it('follows the candidate: assigned to it yes, assigned to the orchestrator only no, without report:read 403', async () => {
    const m = model('anthropic')
    const a = router([m]); const o = orchestratorOf([a])
    await seed([a, o], [m])
    await call(o)
    const [rec] = await records(1, a, o)
    const user = (id: string, roleId: string, routerIds: string[]) => ({ id, email: `${id}@test.invalid`, passwordHash: 'x', roleId, routerIds })
    await writeConfig('roles', [{ id: 'no-report', name: 'No report', permissions: ['router:read'] }])
    await writeConfig('users', [user('on-a', 'viewer', [a.id]), user('on-o', 'viewer', [o.id]), user('blind', 'no-report', [a.id])])
    const read = (id: string) => app.inject({ method: 'GET', url: '/api/usage', headers: { authorization: `Bearer ${createSessionToken(id, 'x')}` } })

    const seenByA = await read('on-a')
    const seenByO = await read('on-o')

    expect(seenByA.statusCode).toBe(200)
    expect(seenByA.body).toContain(rec!.id)
    expect(seenByO.statusCode).toBe(200)
    expect(seenByO.body).not.toContain(rec!.id)
    expect((await read('blind')).statusCode).toBe(403)
  })
})

// ROUT-947: a policy refusal by a candidate's model follows that candidate's "switch model on moderation refusal".
describe('moderation refusal of a candidate through an orchestrator (ROUT-947)', () => {
  it.each([false, true])('switch on=%s: the next candidate answers only when the switch is on', async (on) => {
    const refusing = model('anthropic', { mode: 'mock-refuse' }); const good = model('anthropic')
    const a = router([refusing], { moderationFallback: on }); const b = router([good]); const o = orchestratorOf([a, b])
    await seed([a, b, o], [refusing, good])

    const res = await call(o)

    if (on) {
      expect(res.statusCode).toBe(200)
      expect((await records(2, a, b, o)).map((r) => [r.routerId, r.outcome])).toEqual([[a.id, 'error'], [b.id, 'success']])
    } else {
      expect(res.statusCode).toBe(400)
      expect(res.json().error.message).toContain('Content filtered by policy')
      expect((await records(1, a, b, o)).map((r) => [r.routerId, r.outcome])).toEqual([[a.id, 'error']])
    }
  })
})
