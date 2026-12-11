import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Permission } from '@routerly/shared'
import { buildServer } from '../../../server.js'
import { readConfig, writeConfig } from '../../config/loader.js'
import { createSessionToken, loadSecret } from '../../auth/jwt.js'
import { loadCredentialKey } from '../../../lib/crypto-cred.js'
import { BUILT_IN_ROLES } from '../../auth/roles.js'

// tools/cache-bench (ROUT-1076) in --dry-run against the whole server: the bench configures the instance through
// the management API, the simulated client calls it over HTTP and the provider is tools/provider-mocks with the
// simulated cache. A drift of the API the bench relies on fails here.

interface Rep { rep: number; calls: number; messages: Array<Record<string, any>>; routerlyUsage: Record<string, any> | null; prefixViolations: Array<{ kind: string }> | null }
interface Step {
  id: string; arm: string; reference: string; status: 'ok' | 'skipped' | 'failed'; reason?: string
  appliedConfig: Record<string, any> | null; reps: Rep[]; calls: number | null
  totals: Record<string, number>; perMessage: Record<string, number>; effects: Record<string, any> | null
  ratioToDirect: Record<string, number | null> | null; warnings: Array<{ code: string }>
}
interface Result { run: Record<string, any>; steps: Step[]; leftovers: string[] }
interface Options { [key: string]: unknown }
interface Bench {
  parseOptions: (argv: string[], env: Record<string, string>) => Options
  runBench: (options: Options, log: (line: string) => void, deps?: { processes: () => Promise<number[]> }) => Promise<Result>
  tableMarkdown: (result: Result) => string
  table: (result: Result) => string
}

const tool = (path: string) => new URL(`../../../../../../tools/${path}`, import.meta.url)
const bench = (await import(tool('cache-bench/index.mjs').href)) as Bench
const mockServer = (await import(tool('provider-mocks/index.mjs').href)) as { startMocks: () => Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }> }
const schema = JSON.parse(readFileSync(tool('cache-bench/output.schema.json'), 'utf8')) as object

let app: Awaited<ReturnType<typeof buildServer>>
let validator: FastifyInstance
let url: string
let workdir: string
const tokens: Record<string, string> = {}
/** What the documentation says each token needs, and nothing more. */
const CONFIGURE: Permission[] = ['router:read', 'router:write', 'optimizers:read', 'optimizers:manage', 'model:read', 'settings:read', 'connections:manage']

beforeAll(async () => {
  await loadSecret()
  await loadCredentialKey()
  await writeConfig('settings', { ...(await readConfig('settings')), logLevel: 'fatal', dashboardEnabled: false })
  await writeConfig('roles', [
    ...(await readConfig('roles')),
    { id: 'bench', name: 'Bench', permissions: CONFIGURE },
    { id: 'reports', name: 'Reports', permissions: ['report:read'] },
  ])
  const users = ['admin', 'viewer', 'bench', 'reports']
  await writeConfig('users', users.map((id) => ({ id: `u-${id}`, email: `${id}@example.test`, passwordHash: 'x', roleId: id, routerIds: [] })))
  for (const id of users) tokens[id] = createSessionToken(`u-${id}`, id)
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

const options = (extra: string[] = [], env: Record<string, string> = {}) => bench.parseOptions(
  ['--url', url, '--dry-run', '--workdir', workdir, ...extra],
  { ROUTERLY_BENCH_ADMIN_TOKEN: tokens.bench!, ROUTERLY_BENCH_USAGE_TOKEN: tokens.reports!, ...env },
)
const run = (extra: string[] = [], env: Record<string, string> = {}) => bench.runBench(options(extra, env), () => {})

const leftBehind = async () => [
  ...(await readConfig('routers')).filter((r) => r.name.startsWith('cache-bench-')),
  ...(await readConfig('connections')).filter((c) => (c.label ?? '').startsWith('cache-bench-')),
  ...(await readConfig('instances')),
  ...readdirSync(workdir).filter((name) => name.startsWith('dry-run-')),
]

describe('cache bench --dry-run against the whole server and the provider mock', () => {
  let result: Result
  const log: string[] = []
  const step = (id: string): Step => result.steps.find((s) => s.id === id)!
  const violations = (id: string) => step(id).reps.flatMap((r) => r.prefixViolations!)

  beforeAll(async () => {
    result = await bench.runBench(options(), (line) => log.push(line))
  }, 240_000)

  it('writes an output that follows output.schema.json, and the schema refuses what does not', async () => {
    expect(await validate(result)).toEqual({ status: 200, message: undefined })
    const extra = structuredClone(result) as unknown as { steps: Array<Record<string, unknown>> }
    extra.steps[0]!.surprise = true
    expect((await validate(extra)).status).toBe(400)
    const missing = structuredClone(result) as unknown as { steps: Array<Record<string, unknown>> }
    delete missing.steps[1]!.reps
    expect((await validate(missing)).status).toBe(400)
    const unexplained = structuredClone(result) as unknown as { steps: Array<Record<string, unknown>> }
    unexplained.steps[1]!.status = 'failed'
    expect((await validate(unexplained)).status).toBe(400)
  })

  it('runs every step with the documented permissions, says why it skips, and removes what it created', async () => {
    expect(result.steps.filter((s) => s.status === 'failed').map((s) => `${s.id}: ${s.reason}`)).toEqual([])
    const skipped = result.steps.filter((s) => s.status === 'skipped')
    expect(skipped.filter((s) => s.id.endsWith('-inertia')).map((s) => s.id)).toEqual(['models-2-inertia', 'models-2-keep-inertia', 'models-3-inertia', 'models-3-keep-inertia'])
    expect(skipped.find((s) => s.id === 'models-2-inertia')!.reason).toMatch(/--inertia-policy/)
    // Besides inertia only llmlingua-2 may be skipped, where its model is not installed.
    expect(skipped.filter((s) => !s.id.endsWith('-inertia')).every((s) => s.id.startsWith('optimizer-llmlingua-2'))).toBe(true)
    expect(result.steps).toHaveLength(28)
    expect(result.run.warnings).toEqual([])
    expect(result.run).toMatchObject({ dryRun: true, repetitions: 2, client: { kind: 'simulated' } })
    expect(result.leftovers).toEqual([])
    expect(await leftBehind()).toEqual([])
    expect(bench.table(result).split('\n')).toHaveLength(29)
    const markdown = bench.tableMarkdown(result)
    expect(markdown.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| step') && !l.startsWith('| ---'))).toHaveLength(28)
    expect(markdown).toMatch(/\| models-2-inertia \| skipped: .*--inertia-policy/)
    if (process.env.CACHE_BENCH_TABLE_OUT) writeFileSync(process.env.CACHE_BENCH_TABLE_OUT, markdown)
  })

  it('one model with every setting off writes and reads the cache like the direct run, and rewrites nothing', () => {
    const direct = step('direct')
    const off = step('one-model-off')
    expect(direct.arm).toBe('direct')
    expect(off.appliedConfig).toMatchObject({ keepModelInToolLoop: false, optimizersEnabled: false, inhibitCacheRewrites: false, inhibitCostlierModels: false })
    expect(off.calls).toBe(direct.calls)
    // The expected result of the ladder: cache writes equal to the direct run, within 5%.
    for (const key of ['cacheWrite', 'cacheRead', 'cost'] as const) expect(Math.abs(off.ratioToDirect![key]! - 1), key).toBeLessThanOrEqual(0.05)
    expect(violations('direct')).toEqual([])
    expect(violations('one-model-off')).toEqual([])
    // Two turns at least, the second reading what the first wrote.
    expect(new Set(off.reps[0]!.messages.map((m) => m.turn))).toEqual(new Set([1, 2]))
    expect(off.reps[0]!.messages.at(-1)!.cacheReadTokens).toBeGreaterThan(0)
    // Two sources side by side: Routerly's usage counts what the client's log counts.
    for (const rep of off.reps) {
      expect(rep.routerlyUsage).toMatchObject({ calls: rep.calls, errors: 0, unknownTokenCalls: 0 })
      expect(rep.routerlyUsage!.cacheWrite).toBe(rep.messages.reduce((n, m) => n + m.cacheWriteTokens, 0))
      expect(rep.routerlyUsage!.cacheRead).toBe(rep.messages.reduce((n, m) => n + m.cacheReadTokens, 0))
    }
  })

  it('reports the settings that rewrite the cached prefix, and none while rewrites are inhibited', () => {
    for (const id of ['compactor', 'optimizer-ccr-rewrites']) {
      expect(violations(id).map((v) => v.kind), id).toContain('prefix-rewritten')
      expect(step(id).perMessage.cacheReadTokens, id).toBeLessThan(step('one-model-off').perMessage.cacheReadTokens!)
    }
    for (const id of ['optimizer-ccr', 'optimizer-session-dedup', 'optimizer-headroom']) expect(violations(id), id).toEqual([])
    expect(step('optimizer-ccr').appliedConfig!.inhibitCacheRewrites).toBe(true)
    expect(step('optimizer-ccr-rewrites').appliedConfig!.inhibitCacheRewrites).toBe(false)
  })

  it('configures each step through the API, reads it back, and says what the setting did', () => {
    expect(step('call-settings').appliedConfig!.callConfig).toMatchObject({ enabled: true, clientValues: { effort: 'override' } })
    expect(step('call-settings').effects!.callConfig).toEqual([expect.objectContaining({ applied: { effort: 'low' }, skipped: [] })])
    expect(step('one-model-off').effects).toMatchObject({ callConfig: [], optimizers: {}, compactor: { calls: 0 } })
    expect(step('optimizer-ccr-rewrites').effects!.optimizers.ccr!.calls).toBeGreaterThan(0)
    expect(step('optimizer-ccr').warnings.map((w) => w.code)).toContain('noEffect')
    expect(step('compactor').effects!.compactor.outcomes.compacted).toBeGreaterThan(0)
    expect(step('models-3-keep').appliedConfig!.keepModelInToolLoop).toBe(true)
    expect(step('models-3-keep').appliedConfig!.models).toHaveLength(3)
    expect(step('models-3-keep').appliedConfig!.policies.map((p: { type: string }) => p.type)).toEqual(['context', 'health', 'cheapest', 'performance'])
    for (const rep of step('models-2').reps) expect(Object.keys(rep.routerlyUsage!.byModel).length).toBeGreaterThan(0)
  })

  it('warms up on its own a step that changes what is sent or pauses, without counting it', () => {
    const own = log.filter((line) => line.startsWith('warm-up ')).map((line) => line.split(' ')[1]!)
    expect(own).toEqual(expect.arrayContaining(['call-settings', 'optimizer-ccr-rewrites', 'compactor', 'direct-alternate-over-ttl', 'alternate-over-ttl']))
    for (const id of ['one-model-off', 'models-2', 'models-3-keep']) expect(own).not.toContain(id)
    // The warm-up goes through a router of its own: the usage of the step counts only its repetitions.
    for (const id of ['call-settings', 'optimizer-ccr-rewrites', 'compactor']) {
      for (const rep of step(id).reps) expect(rep.routerlyUsage!.calls, id).toBe(rep.calls)
    }
  })

  it('switches the model between turns, and only the long pause expires the Claude cache', () => {
    const returning = (id: string) => step(id).reps[0]!.messages.filter((m) => m.turn === 3)[0]!
    for (const id of ['alternate-within-ttl', 'alternate-over-ttl']) {
      for (const rep of step(id).reps) expect(Object.keys(rep.routerlyUsage!.byModel).sort(), id).toEqual(['claude-sonnet-4-5', 'gemma3:27b'])
      expect(step(id).reference).toBe(`direct-${id}`)
    }
    expect(returning('alternate-within-ttl').cacheReadTokens).toBeGreaterThan(0)
    expect(returning('alternate-over-ttl').cacheReadTokens).toBe(0)
    expect(returning('direct-alternate-over-ttl').cacheReadTokens).toBe(0)
    expect(returning('direct-alternate-within-ttl').cacheReadTokens).toBeGreaterThan(0)
  })

  it('runs only the steps asked for plus their direct run, against mocks already running', async () => {
    const mocks = await mockServer.startMocks()
    const some = await run(['--steps', 'alternate-over-ttl', '--reps', '1', '--mock-url', mocks.url])
    expect(some.steps.map((s) => `${s.id} ${s.status}`)).toEqual(['direct-alternate-over-ttl ok', 'alternate-over-ttl ok'])
    expect(mocks.requests.length).toBeGreaterThan(0)
    expect(await validate(some)).toEqual({ status: 200, message: undefined })
    await mocks.close()
  }, 60_000)

  it('needs only permissions the built-in admin and operator roles hold, which the viewer does not', () => {
    const role = (id: string) => BUILT_IN_ROLES.find((r) => r.id === id)!.permissions
    for (const id of ['admin', 'operator']) expect(role(id), id).toEqual(expect.arrayContaining([...CONFIGURE, 'report:read']))
    for (const permission of ['router:write', 'optimizers:manage', 'connections:manage']) expect(role('viewer')).not.toContain(permission)
  })

  it('stops, naming the missing permission and leaving nothing behind, when the token may not configure', async () => {
    await expect(run(['--steps', 'one-model-off'], { ROUTERLY_BENCH_ADMIN_TOKEN: tokens.viewer! })).rejects.toThrow(/403: Required permission: connections:manage/)
    expect(await leftBehind()).toEqual([])
  }, 60_000)

  it('stops before any session, without leaking tokens, when the usage token may not read usage', async () => {
    const mocks = await mockServer.startMocks()
    const stopped = await run(['--steps', 'one-model-off', '--mock-url', mocks.url], { ROUTERLY_BENCH_USAGE_TOKEN: tokens.bench! }).then(() => '', (e: Error) => e.message)
    expect(stopped).toMatch(/403: Required permission: report:read/)
    expect(stopped).not.toContain(tokens.bench)
    // Creating the ollama-cloud model runs the reasoning probe (ROUT-1322): /api/show is not a session call.
    expect((mocks.requests as { path: string }[]).filter((r) => r.path !== '/api/show')).toHaveLength(0)
    expect(await leftBehind()).toEqual([])
    await mocks.close()
  }, 60_000)

  it('runs the inertia steps when a policy type is named, and fails the one the instance refuses', async () => {
    const out = await run(['--steps', 'models-2-inertia', '--inertia-policy', 'no-such-policy', '--reps', '1'])
    expect(out.steps.map((s) => s.status)).toEqual(['ok', 'failed'])
    expect(out.steps[1]).toMatchObject({ id: 'models-2-inertia', ratioToDirect: null })
    expect(out.steps[1]!.reason).toMatch(/400/)
    expect(JSON.stringify(out)).not.toContain(tokens.bench)
    expect(JSON.stringify(out)).not.toMatch(/sk-rt-[0-9a-f]{20}/)
    expect(await validate(out)).toEqual({ status: 200, message: undefined })
    expect(await leftBehind()).toEqual([])
  }, 60_000)

  it('a real run needs no other Claude process, and a model of the instance', async () => {
    const go = bench.parseOptions(
      ['--url', url, '--workdir', workdir, '--model-a', 'not-a-model', '--confirm-quota', '--claude-bin', process.execPath],
      { ROUTERLY_BENCH_ADMIN_TOKEN: tokens.admin! },
    )
    await expect(bench.runBench(go, () => {}, { processes: async () => [4242] })).rejects.toThrow(/pid 4242/)
    await expect(bench.runBench(go, () => {}, { processes: async () => [] })).rejects.toThrow(/"not-a-model" is not a model of this instance/)
    expect(await leftBehind()).toEqual([])
  }, 60_000)

  it('never configures a refused host, by address or as the instance public URL, and keeps a foreign directory', async () => {
    await expect(run([], { ROUTERLY_BENCH_REFUSED_HOSTS: '127.0.0.1' })).rejects.toThrow(/production instance/)
    const settings = await readConfig('settings')
    await writeConfig('settings', { ...settings, publicUrl: 'http://192.168.1.37:3000' })
    await expect(run()).rejects.toThrow(/192\.168\.1\.37, a production instance/)
    await writeConfig('settings', settings)
    expect(await leftBehind()).toEqual([])

    const foreign = mkdtempSync(join(tmpdir(), 'cache-bench-foreign-'))
    mkdirSync(join(foreign, 'repo'))
    writeFileSync(join(foreign, 'repo', 'mine.txt'), 'keep')
    const out = await bench.runBench(bench.parseOptions(['--url', url, '--dry-run', '--workdir', foreign, '--steps', 'direct', '--reps', '1'], { ROUTERLY_BENCH_ADMIN_TOKEN: tokens.admin! }), () => {})
    expect(out.steps[0]!.status).toBe('failed')
    expect(out.steps[0]!.reason).toMatch(/not created by the cache bench/)
    expect(readFileSync(join(foreign, 'repo', 'mine.txt'), 'utf8')).toBe('keep')
    rmSync(foreign, { recursive: true, force: true })
  }, 60_000)
})
