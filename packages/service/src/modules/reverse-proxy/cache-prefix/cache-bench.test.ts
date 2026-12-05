import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { buildServer } from '../../../server.js'
import { readConfig, writeConfig } from '../../config/loader.js'
import { createSessionToken, loadSecret } from '../../auth/jwt.js'
import { loadCredentialKey } from '../../../lib/crypto-cred.js'

// tools/cache-bench (ROUT-1076) against the whole server: the bench configures the instance through the management
// API, a stand-in client calls it over HTTP and the provider is tools/provider-mocks with the simulated cache.

interface Counters { calls: number; costEquivalent: number; totals: Record<string, number>; perMessage: Record<string, number> }
interface Rung {
  id: string; via: string; reference: string; status: 'ok' | 'skipped' | 'failed'; reason?: string
  config: Record<string, any> | null
  claude: (Counters & { messages: Array<Record<string, any>> }) | null
  routerly: (Counters & { errors: number; models: Record<string, number>; effects: Record<string, any> }) | null
  ratioToDirect: Record<string, number | null> | null
}
interface Result { schemaVersion: number; mode: string; rungs: Rung[]; leftovers: string[] }
interface Options { rungs: string[]; reps: number; [key: string]: unknown }
interface Bench {
  parseOptions: (argv: string[], env: Record<string, string>) => Options
  runBench: (options: Options, log: (line: string) => void) => Promise<Result>
}

const root = '../../../../../../tools'
const tool = (path: string) => new URL(`${root}/${path}`, import.meta.url)
const bench = (await import(tool('cache-bench/index.mjs').href)) as Bench
const metrics = (await import(tool('cache-bench/metrics.mjs').href)) as {
  fromUsageRecord: (r: unknown) => Record<string, number>
  summarize: (m: unknown[]) => Counters
  compare: (a: Counters, b: Counters) => Record<string, number | null>
}
const client = (await import(tool('cache-bench/client.mjs').href)) as {
  readSession: (dir: string, id: string) => Promise<Array<Record<string, number>>>
  clientEnv: (dir: string, target: unknown, source: Record<string, string>, ttl?: string) => Record<string, string>
}
const routerly = (await import(tool('cache-bench/routerly.mjs').href)) as { findModel: (models: unknown[], wanted: string) => { id: string } }
const mockServer = (await import(tool('provider-mocks/index.mjs').href)) as { startMocks: () => Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }> }
const schema = JSON.parse(readFileSync(tool('cache-bench/output.schema.json'), 'utf8')) as object
const fakeClaude = fileURLToPath(tool('cache-bench/fake-claude.mjs'))

let app: Awaited<ReturnType<typeof buildServer>>
let validator: FastifyInstance
let url: string
let workdir: string
const tokens: Record<string, string> = {}

beforeAll(async () => {
  await loadSecret()
  await loadCredentialKey()
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal', dashboardEnabled: false })
  await writeConfig('roles', [...(await readConfig('roles')), { id: 'no-reports', name: 'No reports', permissions: ['router:read', 'model:read'] }])
  const users = [['admin', 'admin'], ['viewer', 'viewer'], ['no-reports', 'no-reports']] as const
  await writeConfig('users', users.map(([id, roleId]) => ({ id: `u-${id}`, email: `${id}@example.test`, passwordHash: 'x', roleId, routerIds: [] })))
  for (const [id, roleId] of users) tokens[id] = createSessionToken(`u-${id}`, roleId)
  app = await buildServer()
  url = await app.listen({ port: 0, host: '127.0.0.1' })
  workdir = mkdtempSync(join(tmpdir(), 'cache-bench-test-'))
  // The output contract is checked by the validator the service itself uses, with nothing coerced or removed.
  validator = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, strict: false } } })
  validator.post('/', { schema: { body: schema } }, async () => ({ valid: true }))
  await validator.ready()
})

afterAll(async () => {
  await app.close()
  await validator.close()
  rmSync(workdir, { recursive: true, force: true })
})

const validate = async (value: unknown) => {
  const res = await validator.inject({ method: 'POST', url: '/', payload: value as object })
  return { status: res.statusCode, message: (res.json() as { message?: string }).message }
}

const run = (extra: string[] = [], env: Record<string, string> = {}) => bench.runBench(
  bench.parseOptions(
    ['--routerly', url, '--dry-run', '--claude', fakeClaude, '--workdir', workdir, ...extra],
    { ROUTERLY_BENCH_TOKEN: tokens.admin!, ...env },
  ),
  () => {},
)

const benchObjects = async () => [
  ...(await readConfig('routers')).filter((r) => r.name.startsWith('cache-bench-')),
  ...(await readConfig('connections')).filter((c) => (c.label ?? '').startsWith('cache-bench-')),
  ...(await readConfig('instances')),
]

describe('cache bench --dry-run against the whole server and the provider mock', () => {
  let result: Result
  const rung = (id: string): Rung => result.rungs.find((r) => r.id === id)!

  beforeAll(async () => {
    result = await run()
  }, 240_000)

  it('writes an output that follows output.schema.json, and the schema refuses what does not', async () => {
    expect(await validate(result)).toEqual({ status: 200, message: undefined })
    const extra = structuredClone(result) as Result & { rungs: Array<Record<string, unknown>> }
    extra.rungs[0]!.surprise = true
    expect((await validate(extra)).status).toBe(400)
    const missing = structuredClone(result) as unknown as { rungs: Array<Record<string, unknown>> }
    delete missing.rungs[1]!.claude
    expect((await validate(missing)).status).toBe(400)
  })

  it('runs every rung, skips inertia where the instance has no such policy, and removes what it created', async () => {
    const byStatus = (status: string) => result.rungs.filter((r) => r.status === status).map((r) => `${r.id} ${r.reason ?? ''}`.trim())
    expect(byStatus('failed')).toEqual([])
    expect(byStatus('skipped')).toEqual(['models-2-inertia', 'models-2-keep-inertia', 'models-3-inertia', 'models-3-keep-inertia']
      .map((id) => `${id} this instance has no inertia policy`))
    expect(result.rungs).toHaveLength(25)
    expect(result.leftovers).toEqual([])
    expect(await benchObjects()).toEqual([])
  })

  it('the router with every setting off writes and reads the cache like the direct run', () => {
    const direct = rung('direct-task')
    const off = rung('router-off')
    expect(direct.claude!.calls).toBe(3)
    expect(direct.routerly).toBeNull()
    expect(off.claude!.calls).toBe(3)
    expect(off.config).toMatchObject({ keepModelInToolLoop: false, optimizersEnabled: false, allowCacheRewrites: false })
    // The expected result of the ladder: cache writes equal to the direct run, within 5%.
    for (const key of ['cacheWrite', 'cacheRead', 'costEquivalent'] as const) {
      expect(Math.abs(off.ratioToDirect![key]! - 1), key).toBeLessThanOrEqual(0.05)
    }
    expect(direct.claude!.messages[0]!.cacheReadTokens).toBe(off.claude!.messages[0]!.cacheReadTokens)
    expect(off.claude!.totals.cacheReadTokens).toBeGreaterThan(0)
    // Two sources, one truth: Routerly's usage counts what the client's log counts.
    for (const field of ['contextTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens']) {
      expect(off.routerly!.totals[field], field).toBe(off.claude!.totals[field])
    }
  })

  it('configures each rung through the API and reads it back from the instance', () => {
    expect(rung('call-settings').config!.callConfig).toMatchObject({ enabled: true, clientValues: { effort: 'override' } })
    expect(rung('optimizer-rtk').config).toMatchObject({ optimizersEnabled: true, optimizers: { steps: [{ id: 'rtk', enabled: true }] } })
    expect(rung('optimizer-ccr-rewrites').config!.allowCacheRewrites).toBe(true)
    expect(rung('compactor').config!.compactor.enabled).toBe(true)
    expect(rung('models-3-keep').config!.keepModelInToolLoop).toBe(true)
    expect(rung('models-3-keep').config!.models).toHaveLength(3)
    // The output says what each setting did, so a rung whose setting never applied cannot pass for a measure.
    expect(rung('router-off').routerly!.effects).toMatchObject({ callConfig: [], optimizers: {}, compactor: { calls: 0 } })
    expect(rung('call-settings').routerly!.effects.callConfig).toEqual([expect.objectContaining({ applied: { effort: 'low' }, skipped: [], calls: 3 })])
    expect(rung('optimizer-caveman').routerly!.effects.optimizers.caveman!.calls).toBeGreaterThan(0)
    expect(rung('compactor').routerly!.effects.compactor.outcomes.compacted).toBeGreaterThan(0)
    // A compactor that rewrites the history costs more cache writes than the same task untouched.
    expect(rung('compactor').claude!.totals.cacheWriteTokens).toBeGreaterThan(rung('router-off').claude!.totals.cacheWriteTokens!)
  })

  it('warms what every run shares first, so no rung pays it for coming first', () => {
    // models-2 and models-2-keep send the same calls to the same model: the order of the rungs changes nothing.
    expect(rung('models-2').claude!.totals).toEqual(rung('models-2-keep').claude!.totals)
    expect(rung('models-2').claude!.messages[0]!.cacheReadTokens).toBeGreaterThan(0)
  })

  it('switches the model between turns, and the pause expires the Claude cache', () => {
    const third = (id: string) => rung(id).claude!.messages.filter((m) => m.turn === 3)[0]!
    for (const id of ['alternate-within', 'alternate-beyond']) {
      expect(Object.keys(rung(id).routerly!.models).sort()).toEqual(['claude-sonnet-4-5', 'gemma3:27b'])
      expect(rung(id).routerly!.errors).toBe(0)
    }
    expect(third('alternate-within').cacheReadTokens).toBeGreaterThan(0)
    expect(third('alternate-beyond').cacheReadTokens).toBe(0)
    expect(third('direct-conversation-gap').cacheReadTokens).toBe(0)
    expect(rung('alternate-beyond').reference).toBe('direct-conversation-gap')
  })

  it('runs only the rungs asked for plus their reference, and repeats them', async () => {
    const some = await run(['--rungs', 'router-off', '--reps', '2'])
    expect(some.rungs.map((r) => r.id)).toEqual(['direct-task', 'router-off'])
    expect(some.rungs[1]!.claude!.messages.map((m) => m.rep)).toEqual([1, 1, 1, 2, 2, 2])
    expect(await validate(some)).toEqual({ status: 200, message: undefined })
  }, 60_000)

  it('uses provider mocks that are already running when given their address', async () => {
    const mocks = await mockServer.startMocks()
    const out = await run(['--rungs', 'alternate-beyond', '--mock-url', mocks.url])
    expect(out.rungs.map((r) => r.status)).toEqual(['ok', 'ok'])
    expect(mocks.requests.length).toBeGreaterThan(0)
    await mocks.close()
  }, 60_000)

  it('stops before the ladder when a direct run fails, and still removes what it created', async () => {
    // A real run (no --dry-run) sends the direct runs to the client's own provider: the stand-in has none.
    const models = await bench.runBench(
      bench.parseOptions(['--routerly', url, '--claude', fakeClaude, '--workdir', workdir, '--models', 'not-a-model'], { ROUTERLY_BENCH_TOKEN: tokens.admin! }), () => {},
    ).catch((e: Error) => e.message)
    expect(models).toMatch(/"not-a-model" is not a model of this instance/)
    await expect(run(['--rungs', 'router-off', '--claude', '/no/such/claude'])).rejects.toThrow(/cannot run the client/)
    expect(await benchObjects()).toEqual([])
  }, 60_000)

  it('stops with the instance refusal when the token may not configure routers', async () => {
    await expect(run(['--rungs', 'router-off'], { ROUTERLY_BENCH_TOKEN: tokens.viewer! })).rejects.toThrow(/POST \/api\/connections -> 403/)
    expect(await benchObjects()).toEqual([])
  }, 60_000)

  it('marks a routed rung failed, without leaking tokens, when the usage token may not read usage', async () => {
    const out = await run(['--rungs', 'router-off'], { ROUTERLY_BENCH_USAGE_TOKEN: tokens['no-reports']! })
    expect(out.rungs.map((r) => r.status)).toEqual(['ok', 'failed'])
    expect(out.rungs[1]!.reason).toMatch(/GET \/api\/usage -> 403/)
    expect(JSON.stringify(out)).not.toContain(tokens['no-reports'])
    expect(JSON.stringify(out)).not.toMatch(/sk-rt-[0-9a-f]{20}/)
    expect(await validate(out)).toEqual({ status: 200, message: undefined })
    expect(await benchObjects()).toEqual([])
  }, 60_000)

  it('refuses a real run without models and a repository directory it did not create', async () => {
    expect(() => bench.parseOptions(['--routerly', url], { ROUTERLY_BENCH_TOKEN: 'x' })).toThrow(/--models/)
    expect(() => bench.parseOptions(['--dry-run'], { ROUTERLY_BENCH_TOKEN: 'x' })).toThrow(/--routerly/)
    const foreign = mkdtempSync(join(tmpdir(), 'cache-bench-foreign-'))
    mkdirSync(join(foreign, 'repo'))
    writeFileSync(join(foreign, 'repo', 'mine.txt'), 'keep')
    const out = bench.runBench(bench.parseOptions(['--routerly', url, '--dry-run', '--claude', fakeClaude, '--workdir', foreign, '--rungs', 'direct-task'], { ROUTERLY_BENCH_TOKEN: tokens.admin! }), () => {})
    await expect(out).rejects.toThrow(/not created by the cache bench/)
    expect(readFileSync(join(foreign, 'repo', 'mine.txt'), 'utf8')).toBe('keep')
    rmSync(foreign, { recursive: true, force: true })
  }, 60_000)
})

describe('cache bench counters', () => {
  it('asks the same cache lifetime of every run, whatever the shell says', () => {
    const shell = { ENABLE_PROMPT_CACHING_1H: '1' }
    expect(client.clientEnv('/cfg', undefined, shell)).toMatchObject({ FORCE_PROMPT_CACHING_5M: '1' })
    expect(client.clientEnv('/cfg', undefined, shell).ENABLE_PROMPT_CACHING_1H).toBeUndefined()
    expect(client.clientEnv('/cfg', undefined, {}, '1h')).toMatchObject({ ENABLE_PROMPT_CACHING_1H: '1' })
    expect(client.clientEnv('/cfg', undefined, {}, 'client').FORCE_PROMPT_CACHING_5M).toBeUndefined()
  })

  it('finds a model by id or upstream name, and never picks one of two connections on its own', () => {
    const models = [{ id: 'a/claude-x', upstreamModelId: 'claude-x' }, { id: 'b/claude-x', upstreamModelId: 'claude-x' }, { id: 'a/claude-y', upstreamModelId: 'claude-y' }]
    expect(routerly.findModel(models, 'claude-y').id).toBe('a/claude-y')
    expect(routerly.findModel(models, 'b/claude-x').id).toBe('b/claude-x')
    expect(() => routerly.findModel(models, 'claude-x')).toThrow(/on 2 connections/)
  })

  it('weighs writes 1.25x, reads 0.1x and output 5x, and compares with the direct run', () => {
    const message = { contextTokens: 160, inputTokens: 10, cacheWriteTokens: 100, cacheReadTokens: 50, outputTokens: 4 }
    expect(metrics.summarize([message]).costEquivalent).toBe(10 + 125 + 5 + 20)
    expect(metrics.fromUsageRecord({ inputTokens: 160, cachedInputTokens: 50, cacheCreationInputTokens: 100, outputTokens: 4 })).toEqual(message)
    expect(metrics.compare(metrics.summarize([message, message]), metrics.summarize([message]))).toEqual({ calls: 2, cacheWrite: 2, cacheRead: 2, costEquivalent: 2 })
    expect(metrics.compare(metrics.summarize([message]), metrics.summarize([]))).toEqual({ calls: null, cacheWrite: null, cacheRead: null, costEquivalent: null })
  })

  it('counts one message per id in a session log, with its last counters, and skips the client own lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-bench-log-'))
    mkdirSync(join(dir, 'projects', 'p'), { recursive: true })
    const line = (id: string, model: string, output: number) => JSON.stringify({
      type: 'assistant', message: { id, model, usage: { input_tokens: 3, cache_creation_input_tokens: 20, cache_read_input_tokens: 7, output_tokens: output, cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 15 } } },
    })
    writeFileSync(join(dir, 'projects', 'p', 's.jsonl'), ['{"type":"user"}', line('m1', 'claude-x', 1), line('m1', 'claude-x', 9), line('m2', '<synthetic>', 0), 'not json'].join('\n'))
    expect(await client.readSession(dir, 's')).toEqual([{
      id: 'm1', model: 'claude-x', contextTokens: 30, inputTokens: 3, cacheWriteTokens: 20, cacheWrite5mTokens: 5, cacheWrite1hTokens: 15, cacheReadTokens: 7, outputTokens: 9,
    }])
    rmSync(dir, { recursive: true, force: true })
  })

  it('never lets a base URL or a session of the shell reach a run', () => {
    const shell = { PATH: '/bin', ANTHROPIC_BASE_URL: 'http://elsewhere', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', CLAUDE_CODE_USE_BEDROCK: '1' }
    const direct = client.clientEnv('/cfg', undefined, shell)
    expect(direct).toMatchObject({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/cfg' })
    expect([direct.ANTHROPIC_BASE_URL, direct.CLAUDECODE, direct.CLAUDE_CODE_USE_BEDROCK]).toEqual([undefined, undefined, undefined])
    const routed = client.clientEnv('/cfg', { baseUrl: 'http://routerly', token: 't' }, shell)
    expect([routed.ANTHROPIC_BASE_URL, routed.ANTHROPIC_AUTH_TOKEN, routed.ANTHROPIC_API_KEY]).toEqual(['http://routerly', 't', undefined])
  })
})
