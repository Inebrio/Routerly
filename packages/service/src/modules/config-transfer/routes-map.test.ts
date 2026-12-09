import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { CONFIG_EXPORT_SECTIONS, type ConfigExportSection } from '@routerly/shared'

vi.mock('../config/loader.js', async (orig) => ({ ...(await orig<object>()), readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn(() => 'test-jwt'), verifyToken: vi.fn(), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../usage/activity.js', () => ({ readActivity: vi.fn(async () => []), appendActivity: vi.fn(async () => {}) }))
vi.mock('../catalog/sync.js', async (orig) => ({ ...(await orig<object>()), syncModelsFromCatalog: vi.fn(), syncConnectionsFromCatalog: vi.fn(async () => ({ added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false })) }))
vi.mock('../telemetry/telemetry.js', () => ({ pingTelemetry: vi.fn() }))
vi.mock('bcrypt', () => ({ default: { hash: vi.fn(), compare: vi.fn() } }))

import { apiRoutes } from '../api/api.js'
import { readConfig, updateConfig, writeConfig } from '../config/loader.js'
import { updateConfigVia } from '../../test-support/update-config.js'
import { verifyToken } from '../auth/jwt.js'
import { injectForImport } from '../mcp/management-client.js'
import {
  CONNECTION_EXPORT_FIELDS, EXPERIMENT_EXPORT_FIELDS, MODEL_EXPORT_FIELDS, PROFILE_EXPORT_FIELDS, ROUTER_EXPORT_FIELDS,
  SPEND_GROUP_EXPORT_FIELDS,
} from './document.js'
import { IMPORT_STEPS, NOT_IMPORTABLE_REASON, notImportableFields } from './routes-map.js'

const EXPORT_FIELDS: Record<ConfigExportSection, Record<string, string>> = {
  connections: CONNECTION_EXPORT_FIELDS, models: MODEL_EXPORT_FIELDS, spendGroups: SPEND_GROUP_EXPORT_FIELDS,
  profiles: PROFILE_EXPORT_FIELDS, routers: ROUTER_EXPORT_FIELDS, experiments: EXPERIMENT_EXPORT_FIELDS,
}

describe('routes-map tables against the export tables', () => {
  for (const section of CONFIG_EXPORT_SECTIONS) {
    it(`${section}: every exported field has a route or a reason, and only those`, () => {
      const steps = IMPORT_STEPS[section]
      const reasons = NOT_IMPORTABLE_REASON[section] ?? {}
      expect(Object.keys(steps).sort()).toEqual(Object.keys(EXPORT_FIELDS[section]).sort())
      for (const [field, use] of Object.entries(EXPORT_FIELDS[section])) {
        if (use === 'skip') expect(steps[field], field).toBe('none')
        if (use === 'secret') expect(steps[field], field).not.toBe('none')
        if (use === 'export') expect(steps[field] !== 'none' || field in reasons, `${section}.${field} has neither a route nor a reason`).toBe(true)
      }
      for (const field of Object.keys(reasons)) {
        expect(steps[field], field).toBe('none')
        expect(EXPORT_FIELDS[section][field], field).toBe('export')
      }
    })
  }

  it('notImportableFields lists only the valued fields without a route', () => {
    expect(notImportableFields('routers', { id: 'r', name: 'x', description: 'd', profileId: undefined })).toEqual(['description'])
    expect(notImportableFields('connections', { id: 'c', label: 'x' })).toEqual([])
  })
})

// ── Field by field round trip through the real routes ──────────────────────────────────────────────────────────────

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
afterEach(() => vi.clearAllMocks())

let store: Record<string, any>
async function app(): Promise<FastifyInstance> {
  store = {
    users: [{ id: 'admin', email: 'a@x', roleId: 'admin', routerIds: [] }],
    settings: { notifications: { channels: [{ id: 'ch1', provider: 'slack', botToken: 'x', channelId: 'y' }] } },
    connections: [{ id: 'oa', label: 'oa', providerId: 'openai', enabled: true, credentials: { apiKey: 'sk' } }],
    instances: [
      { id: 'oa/gpt', connectionId: 'oa', upstreamModelId: 'gpt-4o', contextWindow: 128000, enabled: true, cost: { inputPerMillion: 1, outputPerMillion: 2 } },
      { id: 'oa/mini', connectionId: 'oa', upstreamModelId: 'gpt-4o-mini', contextWindow: 128000, enabled: true, cost: { inputPerMillion: 1, outputPerMillion: 2 } },
    ],
    routers: [{ id: 'r-base', name: 'base', models: [{ modelId: 'oa/gpt' }], tokens: [], members: [], autoRouting: true }],
    profiles: [
      { id: 'p-route', kind: 'routing', label: 'R', version: 1, builtin: false, policies: [], selector: 'argmax', fallbackStrategy: 'next-best' },
      { id: 'p-opt', kind: 'optimizer', label: 'O', version: 1, builtin: false, optimizers: { steps: [] } },
      { id: 'p-sec', kind: 'security', label: 'S', version: 1, builtin: false, guardrails: { rules: [] }, pii: { policies: [] } },
    ],
    spendGroups: [{ id: 'g-parent', name: 'parent', routerIds: [], limits: [], createdAt: '2026-01-01' }],
    experiments: [], models: [],
  }
  vi.mocked(verifyToken).mockReturnValue({ sub: 'admin' } as any)
  mockReadConfig.mockImplementation(async (k: string) => store[k] ?? [])
  vi.mocked(writeConfig as any).mockImplementation(async (k: string, v: any) => { store[k] = v })
  vi.mocked(updateConfig as any).mockImplementation(updateConfigVia(mockReadConfig, vi.mocked(writeConfig as any)))
  const a = Fastify({ logger: { level: 'error' } })
  await a.register(apiRoutes)
  await a.ready()
  return a
}

const H = { authorization: 'Bearer valid' }
const tokens = [{ id: 'tk-1', token: 'sk-rt-roundtrip-token-0001', createdAt: '2026-01-01T00:00:00.000Z' }]

/** One element per case: the creation body (import context), the update-only fields and the routes that take them. */
type Case = {
  section: ConfigExportSection; file: string; url: string; id: string
  element: Record<string, unknown>
  /** How the stored element is found when the POST does not keep the id yet (connections, ROUT-1319 B1). */
  findBy?: (e: any) => boolean
  /** Fields the stored form keeps in another shape: compared with this value. */
  stored?: Record<string, unknown>
}

const CASES: Case[] = [
  {
    section: 'connections', file: 'connections', url: '/api/connections', id: 'c-rt',
    findBy: (e) => e.label === 'Round trip',
    element: {
      providerId: 'openai', providerName: 'Acme', label: 'Round trip', endpoint: 'https://llm.example.com/v1', enabled: false,
      privacy: { retention: { value: 'zero', source: 'operator', verifiedAt: '2026-01-01' } }, catalogSync: false,
      quota: { weights: { output: 3 } }, quotaBased: true, quotaCost: { inputPerMillion: 1, outputPerMillion: 4 },
      credentials: { apiKey: 'sk-roundtrip' },
    },
  },
  {
    section: 'models', file: 'instances', url: '/api/instances', id: 'oa/round-trip',
    element: {
      connectionId: 'oa', upstreamModelId: 'round-trip', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 64000,
      timeout: 30000, limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 5 }],
      privacy: { training: { value: 'excluded', source: 'operator', verifiedAt: '2026-01-01' } },
      capabilities: { vision: true }, enabled: false,
    },
  },
  {
    section: 'spendGroups', file: 'spendGroups', url: '/api/spend-groups', id: 'g-rt',
    element: { name: 'Round trip', description: 'A group', parentId: 'g-parent', routerIds: ['r-base'], limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 100 }] },
  },
  {
    section: 'profiles', file: 'profiles', url: '/api/profiles', id: 'p-rt',
    element: {
      kind: 'routing', label: 'Round trip', policies: [{ type: 'health', enabled: true }], selector: 'argmax', fallbackStrategy: 'abort',
      privacyRequirements: { zeroRetention: true }, rankingAlgorithm: 'default', traceContent: true,
      callConfig: { enabled: true, tiers: { low: { maxOutputTokens: 64 } }, policies: [] },
    },
  },
  { section: 'profiles', file: 'profiles', url: '/api/profiles', id: 'p-opt-rt', element: { kind: 'optimizer', label: 'Optimizer', optimizers: { steps: [] } } },
  { section: 'profiles', file: 'profiles', url: '/api/profiles', id: 'p-sec-rt', element: { kind: 'security', label: 'Security', guardrails: { rules: [] }, pii: { policies: [] } } },
  {
    section: 'routers', file: 'routers', url: '/api/routers', id: 'r-rt',
    element: {
      name: 'Round trip', models: [{ modelId: 'oa/gpt' }, { modelId: 'oa/mini' }], routingModelId: 'oa/mini', autoRouting: false,
      fallbackRoutingModelIds: ['oa/gpt'], policies: [{ type: 'health', enabled: true }], rankingAlgorithm: 'default', timeoutMs: 45000,
      optimizers: { steps: [] }, optimizersEnabled: true, securityEnabled: true, compactor: { enabled: false, mode: 'never', policies: [] },
      rewrite: { enabled: false }, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['oa/mini'] },
      privacyRequirements: { zeroRetention: true }, quotaPriority: true, quotaLastResort: false,
      quotaConsumptionAlert: { tokensPerHour: 100, enabled: true }, usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 500 } },
      inhibitCacheRewrites: true, inhibitCostlierModels: true, callConfig: { enabled: true, tiers: { low: { maxOutputTokens: 64 } }, policies: [] },
      guardrails: { rules: [] }, pii: { policies: [] },
      notifications: { channels: ['ch1'] }, traceContent: true, moderationFallback: true, keepModelInToolLoop: true, reasoningOutput: 'hide',
      routingProfileId: 'p-route', optimizerProfileId: 'p-opt', securityProfileId: 'p-sec', tokens,
    },
  },
  {
    section: 'routers', file: 'routers', url: '/api/routers', id: 'r-orch-rt',
    element: { name: 'Orchestra', kind: 'orchestrator', models: [], candidates: [{ routerId: 'r-base' }] },
  },
  {
    section: 'routers', file: 'routers', url: '/api/routers', id: 'r-pass-rt',
    element: {
      name: 'Pass', kind: 'passthrough', slug: 'pass-rt', models: [{ modelId: '__passthrough__' }, { modelId: 'oa/gpt' }],
      exceptions: [{ id: 'exc-1', match: 'gpt-4o', targetModelId: 'oa/gpt' }],
    },
  },
  {
    section: 'experiments', file: 'experiments', url: '/api/experiments', id: 'e-rt',
    element: {
      name: 'Round trip', description: 'A vs B', rotation: 'sticky', stickyKey: 'conversation', variants: [{ id: 'v1', routerId: 'r-base', name: 'A', weight: 1 }],
      judge: { enabled: true, modelId: 'oa/mini', criteria: ['accuracy'], sampleRate: 0.5 }, minSamplesPerVariant: 20, tokens,
    },
  },
]

/** Splits an element by step: the creation body, the update route body, the profile assignment. */
function split(section: ConfigExportSection, element: Record<string, unknown>) {
  const steps = IMPORT_STEPS[section]
  const post: Record<string, unknown> = {}
  const update: Record<string, unknown> = {}
  const profiles: Record<string, unknown> = {}
  const state: Record<string, unknown> = {}
  const PROFILE_KIND: Record<string, string> = { routingProfileId: 'routing', optimizerProfileId: 'optimizer', securityProfileId: 'security' }
  for (const [k, v] of Object.entries(element)) {
    if (v === undefined) continue
    const step = steps[k]
    if (step === 'post' || step === 'tokens') post[k] = v
    else if (step === 'put' || step === 'patch') update[k] = v
    else if (step === 'profiles') profiles[PROFILE_KIND[k]!] = v
    else if (step === 'state') state[k] = v
    else throw new Error(`${section}.${k}: step ${step} has no round trip here`)
  }
  return { post, update, profiles, state }
}

describe('routes-map round trip: each field reaches the stored element through the route the table names', () => {
  for (const c of CASES) {
    it(`${c.section} ${c.id}`, async () => {
      const a = await app()
      const { post, update, profiles, state } = split(c.section, c.element)
      const created = await injectForImport((o) => a.inject(o), { userId: 'admin', via: 'session' }, { url: c.url, body: { ...post, id: c.id } })
      expect(created.statusCode, created.payload).toBeLessThan(300)
      const find = () => (store[c.file] as any[]).find(c.findBy ?? ((e) => e.id === c.id))
      const id = find().id
      if (Object.keys(update).length > 0) {
        const method = c.section === 'routers' ? 'PUT' : 'PATCH'
        const url = `${c.url}/${encodeURIComponent(id)}`
        const res = await a.inject({ method, url, headers: H, payload: update })
        expect(res.statusCode, res.payload).toBeLessThan(300)
      }
      if (Object.keys(profiles).length > 0) {
        const res = await a.inject({ method: 'PUT', url: `/api/routers/${id}/profiles`, headers: H, payload: profiles })
        expect(res.statusCode, res.payload).toBeLessThan(300)
      }
      if (Object.keys(state).length > 0) {
        const res = await a.inject({ method: 'POST', url: '/api/models/state', headers: H, payload: { ids: [id], ...state } })
        expect(res.statusCode, res.payload).toBeLessThan(300)
      }
      await a.close()
      const saved = find()
      // ROUT-1319 (B1) makes the connection POST keep the imported id; until then it is generated.
      if (c.section !== 'connections') expect(saved.id).toBe(c.id)
      for (const [field, value] of Object.entries(c.element)) {
        if (value === undefined) continue
        if (field === 'credentials') expect(saved.credentials, field).toMatchObject(value as object)
        else if (field === 'tokens') expect(saved.tokens.map((t: any) => [t.id, t.token]), field).toEqual((value as any[]).map(t => [t.id, t.token]))
        else expect(saved[field], `${c.section}.${field}`).toEqual(c.stored?.[field] ?? value)
      }
    })
  }

  it('every field with a route of every section is covered by a case', () => {
    for (const section of CONFIG_EXPORT_SECTIONS) {
      const covered = new Set(CASES.filter(c => c.section === section).flatMap(c => Object.keys(c.element)))
      const routed = Object.entries(IMPORT_STEPS[section]).filter(([, s]) => s !== 'id' && s !== 'none').map(([f]) => f)
      // rankingDecision needs a decision model on a provider this harness does not run: its route test is api.ranking-decision.
      expect(routed.filter(f => !covered.has(f) && f !== 'rankingDecision'), section).toEqual([])
    }
  })
})
