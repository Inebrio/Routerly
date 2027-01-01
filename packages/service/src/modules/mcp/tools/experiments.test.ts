import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'
import type { McpManagementApi, Permission } from '@routerly/shared'

vi.mock('../../config/loader.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../config/loader.js')>()), readConfig: vi.fn() }))
vi.mock('../../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { readConfig } from '../../config/loader.js'
import { experimentsRoutes } from '../../api/experiments.js'
import { listExperimentsTool, getExperimentMetricsTool } from './read.js'
import { expectNoSecrets } from './expectNoSecrets.js'
import { mcpAuthContext } from '../../../test-support/mcp-auth.js'

const SECRET = 'sk-rt-exp-secret-value'
const experiment = {
  id: 'exp-1', name: 'Prompt A vs B', rotation: 'weighted',
  variants: [{ id: 'v-a', routerId: 'proj-a', name: 'A', weight: 3 }, { id: 'v-b', routerId: 'proj-b' }],
  tokens: [{ id: 'tok-1', token: SECRET, tokenSnippet: 'sk-rt-exp', createdAt: '2026-08-01T00:00:00.000Z' }],
  judge: { enabled: true, criteria: 'secret-criteria' },
  createdAt: '2026-08-01T00:00:00.000Z',
}
const usage = [
  { id: 'u1', timestamp: '2026-08-01T10:00:00.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 10, outputTokens: 5, cost: 0.01, latencyMs: 100, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a' },
  { id: 'u2', timestamp: '2026-08-01T10:00:01.000Z', routerId: 'proj-b', modelId: 'm1', inputTokens: 10, outputTokens: 5, cost: 0.002, latencyMs: 300, outcome: 'error', experimentId: 'exp-1', experimentVariantId: 'v-b' },
  { id: 'u3', timestamp: '2026-08-01T10:00:02.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 1, outputTokens: 0, cost: 0, latencyMs: 5, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'gone' },
  { id: 'u4', timestamp: '2026-08-02T10:00:00.000Z', routerId: 'proj-a', modelId: 'm1', inputTokens: 1, outputTokens: 1, cost: 0.5, latencyMs: 5, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a' },
]
const routers = [{ id: 'proj-a', name: 'A', models: [] }, { id: 'proj-b', name: 'B', models: [] }]

/** The real experiments routes behind an api.request, as the MCP management client sees them. */
async function routeApi(perms: Permission[]) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req) => { (req as any).dashUser = { id: 'u', permissions: perms } })
  await app.register(experimentsRoutes)
  const api: McpManagementApi = {
    async request(_method, path, opts) {
      const q = new URLSearchParams(Object.entries(opts?.query ?? {}).filter(([, v]) => v !== undefined) as [string, string][]).toString()
      const res = await app.inject({ method: 'GET', url: q ? `${path}?${q}` : path })
      return { status: res.statusCode, body: res.json() }
    },
  }
  return { app, api }
}

const ctx = mcpAuthContext()
beforeEach(() => {
  vi.mocked(readConfig).mockImplementation((async (key: string) => ({ experiments: [experiment], usage, routers } as Record<string, unknown>)[key] ?? []) as never)
})

describe('list_experiments (ROUT-1224)', () => {
  it('returns the allow-listed fields only, never tokens or judge', async () => {
    const { app, api } = await routeApi(['experiments:read'])
    const res = await listExperimentsTool.handler({}, ctx, api)
    expect(JSON.parse(res.content[0]!.text)).toEqual([{
      id: 'exp-1', name: 'Prompt A vs B', rotation: 'weighted',
      variants: [{ variantId: 'v-a', routerId: 'proj-a', name: 'A', weight: 3 }, { variantId: 'v-b', routerId: 'proj-b' }],
    }])
    expectNoSecrets(res.content[0]!.text, [SECRET, 'tok-1', 'secret-criteria', 'tokens'])
    await app.close()
  })

  it('passes the route refusal on (403)', async () => {
    const { app, api } = await routeApi(['report:read'])
    const res = await listExperimentsTool.handler({}, ctx, api)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('403')
    await app.close()
  })
})

describe('get_experiment_metrics (ROUT-1224)', () => {
  it('answers the same JSON as GET /api/experiments/:id/metrics on the same window', async () => {
    const { app, api } = await routeApi(['experiments:read'])
    for (const window of [{}, { from: '2026-08-01T00:00:00.000Z', to: '2026-08-01T23:59:59.000Z' }]) {
      const res = await getExperimentMetricsTool.handler({ id: 'exp-1', ...window }, ctx, api)
      const direct = await api.request('GET', '/api/experiments/exp-1/metrics', { query: window })
      const body = JSON.parse(res.content[0]!.text)
      expect(body).toEqual(direct.body)
      expect(body).toHaveProperty('totalCalls')
      expect(body).toHaveProperty('uncountedRecords')
      expect(body.variants).toHaveLength(2)
    }
    await app.close()
  })

  it('passes on the subscription fields of the route (ROUT-1338), and the route refusal without experiments:read', async () => {
    vi.mocked(readConfig).mockImplementation((async (key: string) => ({
      experiments: [experiment], routers,
      instances: [{ id: 'copilot', connectionId: 'c-cp' }], connections: [{ id: 'c-cp', providerId: 'github-copilot' }],
      usage: [{ id: 'c1', timestamp: '2026-08-01T10:00:00.000Z', routerId: 'proj-a', modelId: 'copilot', modelResolved: true, inputTokens: 10, outputTokens: 5, latencyMs: 100, outcome: 'success', experimentId: 'exp-1', experimentVariantId: 'v-a' }],
    } as Record<string, unknown>)[key] ?? []) as never)
    const { app, api } = await routeApi(['experiments:read'])
    const body = JSON.parse((await getExperimentMetricsTool.handler({ id: 'exp-1' }, ctx, api)).content[0]!.text)
    expect(body).toMatchObject({ subscriptionCalls: 1, subscriptionOnly: true })
    expect(body.variants[0]).toMatchObject({ variantId: 'v-a', subscriptionCalls: 1, subscriptionOnly: true, cost: 0 })
    await app.close()
    const denied = await routeApi(['report:read'])
    const res = await getExperimentMetricsTool.handler({ id: 'exp-1' }, ctx, denied.api)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('403')
    await denied.app.close()
  })

  it('refuses an invalid from before calling the API, and an unknown id with 404', async () => {
    const { app, api } = await routeApi(['experiments:read'])
    const spy = vi.spyOn(api, 'request')
    const bad = await getExperimentMetricsTool.handler({ id: 'exp-1', from: 'yesterday' }, ctx, api)
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toContain('400 invalid_window')
    expect(spy).not.toHaveBeenCalled()
    const missing = await getExperimentMetricsTool.handler({ id: 'nope' }, ctx, api)
    expect(missing.isError).toBe(true)
    expect(missing.content[0]!.text).toBe('404 experiment_not_found: Experiment not found')
    await app.close()
  })

  it('is read-scoped and gated on experiments:read', () => {
    for (const t of [listExperimentsTool, getExperimentMetricsTool]) {
      expect(t.scope).toBe('read')
      expect(t.permission).toBe('experiments:read')
      expect(t.requires.key).toBe('config.store')
    }
  })
})
