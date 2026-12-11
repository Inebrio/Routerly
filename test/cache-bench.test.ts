/**
 * The pure parts of tools/cache-bench: counters, weights, session log, environment, guards and the output
 * schema. The dry run against the real service is in packages/service (reverse-proxy/cache-prefix).
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'

const tool = (name: string) => import(new URL(`../tools/cache-bench/${name}`, import.meta.url).href) as Promise<any>
const metrics = await tool('metrics.mjs')
const client = await tool('client.mjs')
const guard = await tool('guard.mjs')
const ladder = await tool('ladder.mjs')
const routerly = await tool('routerly.mjs')
const bench = await tool('index.mjs')

const usage = (write5m: number, write1h: number) => ({
  input_tokens: 10, cache_creation_input_tokens: write5m + write1h, cache_read_input_tokens: 50, output_tokens: 4,
  cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
})
const message = (write5m = 100, write1h = 0) => ({ index: 1, turn: 1, id: 'm', model: 'claude-x', ...metrics.fromClaudeUsage(usage(write5m, write1h)) })
const stepOf = (messages: any[], routerlyUsage: any = null) => ({ reps: [{ rep: 1, ...metrics.summarize(messages), messages, routerlyUsage }], effects: null })

describe('cache bench counters', () => {
  it('weighs input 1x, writes 1.25x, reads 0.1x and output 5x', () => {
    expect(metrics.WEIGHTS).toEqual({ input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 })
    expect(message().equivalentCost).toBe(10 + 125 + 5 + 20)
    expect(metrics.summarize([message(), message()])).toMatchObject({ calls: 2, equivalentCost: 320, perMessage: { contextTokens: 160, cacheWriteTokens: 100 } })
  })

  it('keeps unknown apart from zero', () => {
    expect(metrics.summarize([]).perMessage).toBeNull()
    expect(metrics.compare(metrics.summarize([message()]), metrics.summarize([]))).toEqual({ cost: null, cacheWrite: null, cacheRead: null })
    expect(metrics.fromClaudeUsage({ input_tokens: 1 })).toMatchObject({ cacheWrite5m: null, cacheWrite1h: null, cacheWriteTokens: 0 })
    const record = { modelId: 'a', outcome: 'success', inputTokens: 160, cachedInputTokens: 50, cacheCreationInputTokens: 100, outputTokens: 4 }
    expect(metrics.summarizeRecords([record, { ...record, callType: 'routing' }])).toMatchObject({ calls: 1, internalCalls: 1, inputUncached: 10, cacheWrite: 100, cacheRead: 50, output: 4 })
    expect(metrics.summarizeRecords([record, { ...record, tokensUnknown: true }])).toMatchObject({ calls: 2, unknownTokenCalls: 1, inputUncached: null, cacheWrite: null, cacheRead: null, output: null })
  })

  it('warns when the two sides write with different cache lifetimes, or the two sources disagree', () => {
    const codes = (step: any, reference: any, plan = {}) => metrics.warningsOf(step, plan, reference).map((w: any) => w.code)
    expect(codes(stepOf([message(100, 0)]), stepOf([message(0, 100)]))).toEqual(['ttlMismatch'])
    expect(codes(stepOf([message()]), stepOf([message()]))).toEqual([])
    expect(codes(stepOf([message()], { calls: 2, unknownTokenCalls: 0, cacheWrite: 100, cacheRead: 50 }), undefined)).toEqual(['usageDiffers'])
    expect(codes(stepOf([message()], { calls: 1, unknownTokenCalls: 0, cacheWrite: 90, cacheRead: 50 }), undefined)).toEqual(['usageDiffers'])
    expect(codes({ reps: [], effects: { optimizers: {}, compactor: { outcomes: {} } } }, undefined, { optimizer: 'rtk' })).toEqual(['noEffect'])
  })

  it('counts one message per id in a session log, with its last counters, and skips the client own lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-bench-log-'))
    mkdirSync(join(dir, 'projects', 'p'), { recursive: true })
    const line = (id: string, model: string, output: number) => JSON.stringify({ type: 'assistant', message: { id, model, usage: { ...usage(5, 15), output_tokens: output } } })
    writeFileSync(join(dir, 'projects', 'p', 's.jsonl'), ['{"type":"user"}', line('m1', 'claude-x', 1), line('m1', 'claude-x', 9), line('m2', '<synthetic>', 0), '{"broken'].join('\n'))
    expect(await client.readSession(dir, 's')).toEqual([expect.objectContaining({ id: 'm1', outputTokens: 9, cacheWrite5m: 5, cacheWrite1h: 15 })])
    expect(await client.readSession(dir, 'absent')).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('cache bench runs', () => {
  it('never lets a base URL or a session of the shell reach a run, and asks one cache lifetime', () => {
    const shell = { PATH: '/bin', HOME: '/me', ANTHROPIC_BASE_URL: 'http://elsewhere', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', ENABLE_PROMPT_CACHING_1H: '1' }
    const direct = client.clientEnv('/cfg', undefined, shell)
    expect(direct).toMatchObject({ PATH: '/bin', HOME: '/me', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/cfg', FORCE_PROMPT_CACHING_5M: '1' })
    expect([direct.ANTHROPIC_BASE_URL, direct.CLAUDECODE, direct.ENABLE_PROMPT_CACHING_1H]).toEqual([undefined, undefined, undefined])
    const dry = client.clientEnv('/cfg', { baseUrl: 'http://routerly', token: 't' }, shell, '1h', '/scratch')
    expect(dry).toMatchObject({ ANTHROPIC_BASE_URL: 'http://routerly', ANTHROPIC_AUTH_TOKEN: 't', HOME: '/scratch', ENABLE_PROMPT_CACHING_1H: '1' })
    expect(dry.ANTHROPIC_API_KEY).toBeUndefined()
    expect(client.clientEnv('/cfg', undefined, {}, 'client').FORCE_PROMPT_CACHING_5M).toBeUndefined()
  })

  it('refuses the production address, also behind a name', async () => {
    expect(guard.REFUSED_HOSTS).toContain('192.168.1.37')
    const resolve = async (host: string) => [{ address: host === 'prod.lan' ? '192.168.1.37' : '10.0.0.1' }]
    for (const url of ['http://192.168.1.37:3000', 'http://prod.lan', 'http://[::ffff:192.168.1.37]']) {
      await expect(guard.assertAllowedHost(url, guard.REFUSED_HOSTS, url.includes('::ffff') ? async () => [{ address: '::ffff:192.168.1.37' }] : resolve)).rejects.toThrow(/production instance/)
    }
    await expect(guard.assertAllowedHost('http://test.lan', guard.REFUSED_HOSTS, resolve)).resolves.toBeUndefined()
  })

  it('asks for the address, the token, and confirmation before it uses quota', () => {
    const env = { ROUTERLY_BENCH_ADMIN_TOKEN: 'x' }
    expect(() => bench.parseOptions(['--dry-run'], env)).toThrow(/--url/)
    expect(() => bench.parseOptions(['--url', 'http://t', '--dry-run'], {})).toThrow(/ROUTERLY_BENCH_ADMIN_TOKEN/)
    expect(() => bench.parseOptions(['--url', 'http://t', '--model-a', 'm'], env)).toThrow(/--confirm-quota/)
    expect(() => bench.parseOptions(['--url', 'http://t', '--model-a', 'm', '--confirm-quota', '--client', 'simulated'], env)).toThrow(/real run uses claude/)
    expect(bench.parseOptions(['--url', 'http://t/', '--dry-run'], env)).toMatchObject({ url: 'http://t', client: 'simulated', reps: 2, gapShort: 30, gapLong: 330, usageToken: 'x' })
  })

  it('selects steps with the direct run they are compared with, and refuses unknown ones', () => {
    const all = ladder.buildLadder()
    expect(ladder.selectSteps(all, ['optimizer-ccr*']).map((s: any) => s.id)).toEqual(['direct', 'optimizer-ccr', 'optimizer-ccr-rewrites'])
    expect(ladder.selectSteps(all, ['alternate-over-ttl']).map((s: any) => s.id)).toEqual(['direct-alternate-over-ttl', 'alternate-over-ttl'])
    expect(() => ladder.selectSteps(all, ['nope'])).toThrow(/unknown step/)
  })

  it('finds a model by id or upstream name, and never picks one of two connections on its own', () => {
    const models = [{ id: 'a/claude-x', upstreamModelId: 'claude-x' }, { id: 'b/claude-x', upstreamModelId: 'claude-x' }, { id: 'a/claude-y', upstreamModelId: 'claude-y' }]
    expect(routerly.findModel(models, 'claude-y').id).toBe('a/claude-y')
    expect(routerly.findModel(models, 'b/claude-x').id).toBe('b/claude-x')
    expect(() => routerly.findModel(models, 'claude-x')).toThrow(/on 2 connections/)
  })
})

describe('cache bench output schema', () => {
  const empty = { appliedConfig: null, reps: [], calls: null, totals: null, perMessage: null, equivalentCost: null, byModel: null, effects: null, ratioToDirect: null, warnings: [] }
  const document = {
    schemaVersion: 1,
    run: {
      date: '2026-01-01T00:00:00Z', commit: null, instanceVersion: null, client: { kind: 'simulated', version: '1' }, dryRun: true, requestedModel: 'claude-x',
      models: { claude: ['claude-x'], gemma: null }, repetitions: 1, gapShortSeconds: 30, gapLongSeconds: 330, cacheTtl: '5m', weights: metrics.WEIGHTS, policies: [], inertiaPolicy: null, warnings: [],
    },
    steps: [{ id: 'models-2-inertia', factor: 'f', arm: 'routerly', reference: 'direct', status: 'skipped', reason: 'no inertia policy', ...empty }],
    leftovers: [],
  }

  it('accepts a result and refuses an unknown field, a missing one, and an ok step without numbers', async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, strict: false } } })
    app.post('/', { schema: { body: JSON.parse(readFileSync(new URL('../tools/cache-bench/output.schema.json', import.meta.url), 'utf8')) } }, async () => ({}))
    const status = async (body: object) => (await app.inject({ method: 'POST', url: '/', payload: body })).statusCode
    expect(await status(document)).toBe(200)
    expect(await status({ ...document, extra: 1 })).toBe(400)
    expect(await status({ ...document, run: { ...document.run, commit: undefined } })).toBe(400)
    expect(await status({ ...document, steps: [{ ...document.steps[0], status: 'ok' }] })).toBe(400)
    await app.close()
  })
})

describe('cache bench table', () => {
  const run = { date: '2026-01-01T00:00:00Z', commit: 'abc1234', dryRun: true, cacheTtl: '5m', weights: metrics.WEIGHTS, warnings: [{ code: 'warmUpFailed', message: 'warm-up of a | b failed' }] }
  const base = { arm: 'routerly', reference: 'direct', reps: [], calls: null, totals: null, perMessage: null, equivalentCost: null, ratioToDirect: null, warnings: [] }
  const m = (m1: number) => metrics.summarize([{ index: 1, turn: 1, id: 'm', model: 'x', ...metrics.fromClaudeUsage({ input_tokens: 10, cache_creation_input_tokens: m1, cache_read_input_tokens: 50, output_tokens: 4 }) }])
  const sum = m(100)
  const result = {
    schemaVersion: 1, run, leftovers: ['router r1'],
    steps: [
      { ...base, id: 'direct', arm: 'direct', status: 'ok', calls: sum.calls, perMessage: sum.perMessage, equivalentCost: sum.equivalentCost, ratioToDirect: { cost: 1, cacheWrite: 1, cacheRead: 1 } },
      { ...base, id: 'one-model-off', status: 'ok', calls: 1, perMessage: sum.perMessage, equivalentCost: sum.equivalentCost, ratioToDirect: { cost: null, cacheWrite: 0, cacheRead: null }, warnings: [{ code: 'noEffect', message: 'changed no request' }] },
      { ...base, id: 'models-2-inertia', status: 'skipped', reason: 'no inertia policy' },
      { ...base, id: 'alternate', status: 'failed', reason: 'client exited 1' },
    ],
  }

  it('prints one row per step with the numbers of the result, a dash for the unknown and the reason of a step not run', () => {
    expect(bench.tableMarkdown(result)).toBe([
      'Run 2026-01-01T00:00:00Z, commit abc1234, dry run, cache lifetime 5m.',
      '',
      '| step | status | calls | context/msg | write/msg | read/msg | cost eq. | ratio cost | ratio write | ratio read |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      '| direct | ok | 1 | 160 | 100 | 50 | 160 | 1 | 1 | 1 |',
      '| one-model-off | ok | 1 | 160 | 100 | 50 | 160 | - | 0 | - |',
      '| models-2-inertia | skipped: no inertia policy | - | - | - | - | - | - | - | - |',
      '| alternate | failed: client exited 1 | - | - | - | - | - | - | - | - |',
      '',
      'Cost eq. is in input-token equivalents (input 1x, cache write 1.25x, cache read 0.1x, output 5x).',
      '',
      'Warnings:',
      '- run: warmUpFailed: warm-up of a \\| b failed',
      '- one-model-off: noEffect: changed no request',
      '',
      'Left on the instance: router r1',
      '',
    ].join('\n'))
  })

  it('refuses a document of another schema version, and reads a file without any instance or token', async () => {
    expect(() => bench.tableMarkdown({ ...result, schemaVersion: 2 })).toThrow(/schema version 1/)
    expect(() => bench.parseOptions(['--table-out', 'x'], {})).toThrow(/--table-out needs --table/)
    expect(bench.parseOptions(['--table', 'r.json', '--table-out', 'o.md'], {})).toMatchObject({ table: 'r.json', tableOut: 'o.md' })
    const dir = mkdtempSync(join(tmpdir(), 'cache-bench-table-'))
    writeFileSync(join(dir, 'r.json'), JSON.stringify(result))
    await bench.main(['--table', join(dir, 'r.json'), '--table-out', join(dir, 'o.md')])
    expect(readFileSync(join(dir, 'o.md'), 'utf8')).toBe(bench.tableMarkdown(result))
    await expect(bench.main(['--table', join(dir, 'absent.json')])).rejects.toThrow(/ENOENT/)
    rmSync(dir, { recursive: true, force: true })
  })
})
