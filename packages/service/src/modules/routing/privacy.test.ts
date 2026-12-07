import { describe, it, expect, vi, afterEach } from 'vitest'
import { PASSTHROUGH_MODEL_ID, type ModelInstance, type PrivacyClaim, type PrivacyMetadata, type ProviderConnection, type RouterConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { readConfig } from '../config/loader.js'
import { resolveEffectiveModel } from '../provider/resolve.js'
import {
  claimExpiry, evaluatePrivacy, isActive, isClaimExpired, mergeRequirements, privacyMetadataSchema,
  privacyRefusal, privacyRequirementsSchema, resolvePrivacyRequirements, PrivacyIneligibleError,
} from './privacy.js'
import { buildPrivacyDiagnostics } from './privacy-diagnostics.js'

const mockReadConfig = vi.mocked(readConfig as (key: string) => Promise<any>)
afterEach(() => vi.clearAllMocks())

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-06-01T00:00:00Z')

const claim = <T extends string>(value: T, over: Partial<PrivacyClaim<T>> = {}): PrivacyClaim<T> =>
  ({ value, source: 'verified', verifiedAt: '2026-05-01', ...over })

const good: PrivacyMetadata = {
  retention: claim('zero'), training: claim('excluded'), region: claim('eu-west-1'),
}

describe('evaluatePrivacy', () => {
  const all = { zeroRetention: true, noTraining: true, regions: ['eu-west-1'] }

  it('is eligible when every requested property is declared, current and matching', () => {
    expect(evaluatePrivacy(good, all, NOW)).toEqual({ eligible: true, reasons: [] })
  })

  it('treats undeclared metadata as unknown for each requested property', () => {
    expect(evaluatePrivacy(undefined, all, NOW).reasons).toEqual(['retention_unknown', 'training_unknown', 'region_unknown'])
  })

  it('only judges the requested properties', () => {
    expect(evaluatePrivacy(undefined, { zeroRetention: true }, NOW).reasons).toEqual(['retention_unknown'])
  })

  it('reports a mismatch when the declared value is the wrong one', () => {
    const meta: PrivacyMetadata = { retention: claim('retained'), training: claim('used'), region: claim('us-east-1') }
    expect(evaluatePrivacy(meta, all, NOW).reasons).toEqual(['retention_mismatch', 'training_mismatch', 'region_mismatch'])
  })

  it('matches regions case-insensitively', () => {
    expect(evaluatePrivacy({ region: claim('EU-West-1') }, { regions: ['eu-west-1'] }, NOW).eligible).toBe(true)
  })

  it('reports expired for a claim past its explicit expiresAt', () => {
    const meta = { retention: claim('zero', { expiresAt: '2026-05-31' }) }
    expect(evaluatePrivacy(meta, { zeroRetention: true }, NOW).reasons).toEqual(['retention_expired'])
  })

  it('expired wins over mismatch (a stale wrong claim is reported as expired)', () => {
    const meta = { retention: claim('retained', { expiresAt: '2026-05-31' }) }
    expect(evaluatePrivacy(meta, { zeroRetention: true }, NOW).reasons).toEqual(['retention_expired'])
  })

  it('verifiedOnly rejects operator-sourced claims as unverified, even when matching', () => {
    const meta = { retention: claim('zero', { source: 'operator' }) }
    expect(evaluatePrivacy(meta, { zeroRetention: true, verifiedOnly: true }, NOW).reasons).toEqual(['retention_unverified'])
  })

  it('operator-sourced claims satisfy requirements without verifiedOnly', () => {
    const meta = { retention: claim('zero', { source: 'operator' }) }
    expect(evaluatePrivacy(meta, { zeroRetention: true }, NOW).eligible).toBe(true)
  })

  it('verifiedOnly alone requests no property: nothing to judge', () => {
    expect(evaluatePrivacy(undefined, { verifiedOnly: true }, NOW).eligible).toBe(true)
  })

  it('an empty region list (disjoint merge) matches nothing', () => {
    expect(evaluatePrivacy(good, { regions: [] }, NOW).reasons).toEqual(['region_mismatch'])
  })
})

describe('claim validity', () => {
  it('defaults to verifiedAt + 365 days', () => {
    const c = claim('zero', { verifiedAt: '2026-01-01' })
    expect(claimExpiry(c)).toBe(Date.parse('2026-01-01') + 365 * DAY)
    expect(isClaimExpired(c, Date.parse('2026-01-01') + 365 * DAY - 1)).toBe(false)
    expect(isClaimExpired(c, Date.parse('2026-01-01') + 365 * DAY)).toBe(true)
  })

  it('an explicit expiresAt overrides the default window', () => {
    const c = claim('zero', { verifiedAt: '2026-01-01', expiresAt: '2026-02-01' })
    expect(isClaimExpired(c, Date.parse('2026-01-15'))).toBe(false)
    expect(isClaimExpired(c, Date.parse('2026-02-01'))).toBe(true)
  })

  it('an unparseable date counts as expired', () => {
    expect(isClaimExpired(claim('zero', { verifiedAt: 'garbage' }), NOW)).toBe(true)
  })
})

describe('isActive / mergeRequirements', () => {
  it('is inactive for nothing, {} and verifiedOnly:false', () => {
    expect(isActive(undefined)).toBe(false)
    expect(isActive({})).toBe(false)
    expect(isActive({ verifiedOnly: false, zeroRetention: false })).toBe(false)
  })

  it('is active for any requested property', () => {
    expect(isActive({ zeroRetention: true })).toBe(true)
    expect(isActive({ regions: ['eu'] })).toBe(true)
  })

  it('strictest wins: booleans are OR-ed', () => {
    expect(mergeRequirements({ zeroRetention: true }, { noTraining: true }, { verifiedOnly: true }, undefined, null))
      .toEqual({ zeroRetention: true, noTraining: true, verifiedOnly: true })
  })

  it('region lists intersect, lower-cased', () => {
    expect(mergeRequirements({ regions: ['EU-west-1', 'eu-central-1'] }, { regions: ['eu-central-1', 'us-east-1'] }).regions).toEqual(['eu-central-1'])
  })

  it('disjoint region lists yield an empty (match-nothing) list that stays active', () => {
    const m = mergeRequirements({ regions: ['eu-west-1'] }, { regions: ['us-east-1'] })
    expect(m.regions).toEqual([])
    expect(isActive(m)).toBe(true)
  })

  it('a requirement on one side only is kept (no relaxation by the other side)', () => {
    expect(mergeRequirements({ regions: ['eu-west-1'] }, {}).regions).toEqual(['eu-west-1'])
  })
})

describe('resolvePrivacyRequirements', () => {
  const router = (over: Partial<RouterConfig> = {}): RouterConfig =>
    ({ id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [], ...over }) as RouterConfig

  function seed(profiles: any[] = [], routers: any[] = []) {
    mockReadConfig.mockImplementation(async (key: string) => (key === 'profiles' ? profiles : key === 'routers' ? routers : []))
  }

  it('is empty when nothing is configured (backward compatible)', async () => {
    seed()
    expect(await resolvePrivacyRequirements(router())).toEqual({})
  })

  it('merges router, bound profile and orchestrator: strictest wins, never "profile wins"', async () => {
    seed(
      [{ id: 'p1', kind: 'routing', version: 1, label: 'P', policies: [], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, baseId: 'auto', privacyRequirements: { noTraining: true, regions: ['eu-west-1', 'eu-central-1'] } }],
      [{ id: 'orch', privacyRequirements: { verifiedOnly: true, regions: ['eu-central-1'] } }],
    )
    const eff = await resolvePrivacyRequirements(router({ routingProfileId: 'p1', privacyRequirements: { zeroRetention: true } }), 'orch')
    expect(eff).toEqual({ zeroRetention: true, noTraining: true, verifiedOnly: true, regions: ['eu-central-1'] })
  })

  it('profile requirements apply even when the router has none of its own', async () => {
    seed([{ id: 'p1', kind: 'routing', version: 1, label: 'P', policies: [], selector: 'argmax', fallbackStrategy: 'next-best', builtin: false, baseId: 'auto', privacyRequirements: { zeroRetention: true } }])
    expect(await resolvePrivacyRequirements(router({ routingProfileId: 'p1' }))).toEqual({ zeroRetention: true })
  })
})

describe('schemas', () => {
  const validClaim = { value: 'zero', source: 'verified', verifiedAt: '2026-05-01' }

  it('accepts a full metadata declaration', () => {
    expect(privacyMetadataSchema.safeParse({ retention: validClaim, training: { ...validClaim, value: 'excluded', reference: 'DPA' }, region: { ...validClaim, value: 'eu-west-1', expiresAt: '2027-01-01T00:00:00Z' } }).success).toBe(true)
  })

  it.each([
    ['unknown key', { retention: validClaim, extra: 1 }],
    ['bad retention value', { retention: { ...validClaim, value: 'yes' } }],
    ['bad source', { retention: { ...validClaim, source: 'trust-me' } }],
    ['missing verifiedAt', { retention: { value: 'zero', source: 'verified' } }],
    ['unparseable date', { retention: { ...validClaim, verifiedAt: '2026-99-99' } }],
    ['reference over 500 chars', { retention: { ...validClaim, reference: 'x'.repeat(501) } }],
    ['bad region format', { region: { ...validClaim, value: 'EU West' } }],
    ['unknown key inside a claim', { retention: { ...validClaim, note: 'x' } }],
  ])('rejects metadata: %s', (_n, body) => {
    expect(privacyMetadataSchema.safeParse(body).success).toBe(false)
  })

  it('requirements: accepts {} and a full set', () => {
    expect(privacyRequirementsSchema.safeParse({}).success).toBe(true)
    expect(privacyRequirementsSchema.safeParse({ zeroRetention: true, noTraining: true, regions: ['eu'], verifiedOnly: true }).success).toBe(true)
  })

  it.each([
    ['empty regions', { regions: [] }],
    ['uppercase region', { regions: ['EU'] }],
    ['unknown key', { zeroRetention: true, bogus: 1 }],
    ['non-boolean flag', { zeroRetention: 'yes' }],
  ])('rejects requirements: %s', (_n, body) => {
    expect(privacyRequirementsSchema.safeParse(body).success).toBe(false)
  })
})

describe('privacyRefusal (503 shape)', () => {
  it('OpenAI lane: server_error', () => {
    expect(privacyRefusal('openai')).toEqual({ status: 503, body: { error: { message: 'No destination of this router satisfies its privacy requirements.', type: 'server_error' } } })
  })
  it('Anthropic lane: overloaded_error', () => {
    expect(privacyRefusal('anthropic')).toEqual({ status: 503, body: { type: 'error', error: { type: 'overloaded_error', message: 'No destination of this router satisfies its privacy requirements.' } } })
  })
  it('orchestrator variant names the orchestrator', () => {
    expect((privacyRefusal('openai', 'orchestrator').body as any).error.message).toBe('No destination of this orchestrator satisfies its privacy requirements.')
  })
  it('PrivacyIneligibleError carries model and reasons under the privacy_ineligible prefix', () => {
    const e = new PrivacyIneligibleError('m1', ['retention_unknown'])
    expect(e.message).toBe('privacy_ineligible: m1 (retention_unknown)')
    expect(e.reasons).toEqual(['retention_unknown'])
  })
})

describe('effective privacy resolution (per-property instance override)', () => {
  const conn = (privacy?: PrivacyMetadata): ProviderConnection =>
    ({ id: 'c1', providerId: 'openai', label: 'c', credentials: {}, enabled: true, ...(privacy ? { privacy } : {}) }) as ProviderConnection
  const inst = (privacy?: PrivacyMetadata): ModelInstance =>
    ({ id: 'openai/gpt', connectionId: 'c1', upstreamModelId: 'gpt', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 0, ...(privacy ? { privacy } : {}) }) as ModelInstance

  it('inherits the connection claims when the instance declares nothing', () => {
    const m = resolveEffectiveModel(inst(), conn(good))
    expect(m.effectivePrivacy).toEqual(good)
    expect(m.privacy).toBeUndefined()
  })

  it('the instance overrides only the properties it declares', () => {
    const own = { retention: claim('retained') }
    const m = resolveEffectiveModel(inst(own), conn(good))
    expect(m.effectivePrivacy?.retention?.value).toBe('retained')
    expect(m.effectivePrivacy?.training).toEqual(good.training)
    expect(m.privacy).toEqual(own)
  })

  it('leaves effectivePrivacy unset when nothing is declared anywhere (unknown)', () => {
    expect(resolveEffectiveModel(inst(), conn()).effectivePrivacy).toBeUndefined()
  })
})

describe('buildPrivacyDiagnostics', () => {
  function seed(connPrivacy: Record<string, PrivacyMetadata | undefined>, routers: RouterConfig[] = []) {
    mockReadConfig.mockImplementation(async (key: string) => {
      if (key === 'connections') return Object.keys(connPrivacy).map((id) => ({ id: `c-${id}`, providerId: 'openai', label: id, credentials: {}, enabled: true, ...(connPrivacy[id] ? { privacy: connPrivacy[id] } : {}) }))
      if (key === 'instances') return Object.keys(connPrivacy).map((id) => ({ id, connectionId: `c-${id}`, upstreamModelId: id, cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 0 }))
      if (key === 'routers') return routers
      return []
    })
  }
  const mk = (over: Partial<RouterConfig>): RouterConfig =>
    ({ id: 'r1', name: 'R', tokens: [], members: [], models: [], policies: [], ...over }) as RouterConfig

  it('everything is eligible, with no reasons, when no requirement is active', async () => {
    seed({ a: undefined })
    const r = mk({ models: [{ modelId: 'a' }] })
    const d = await buildPrivacyDiagnostics(r)
    expect(d.requirements.active).toBe(false)
    expect(d.destinations).toEqual([{ modelId: 'a', role: 'candidate', eligible: true, reasons: [], claims: {} }])
    expect(d.passthrough).toBeUndefined()
  })

  it('lists reasons and claim origin per destination when active', async () => {
    seed({ a: { retention: claim('zero') }, b: undefined })
    const r = mk({ models: [{ modelId: 'a' }, { modelId: 'b' }], privacyRequirements: { zeroRetention: true } })
    const d = await buildPrivacyDiagnostics(r)
    expect(d.requirements).toMatchObject({ active: true, router: { zeroRetention: true }, effective: { zeroRetention: true } })
    expect(d.destinations.map((x) => [x.modelId, x.eligible, x.reasons])).toEqual([['a', true, []], ['b', false, ['retention_unknown']]])
    expect(d.destinations[0]!.claims.retention).toMatchObject({ value: 'zero', origin: 'connection', expired: false })
  })

  it('includes a routing-LLM and a guardrail judge as destinations with their role', async () => {
    seed({ a: undefined, judge: undefined, g: undefined })
    const r = mk({
      models: [{ modelId: 'a' }],
      privacyRequirements: { zeroRetention: true },
      securityEnabled: true,
      policies: [{ type: 'llm', enabled: true, config: { routingModelId: 'judge' } }] as any,
      guardrails: { rules: [{ id: 'x', type: 'topic', enabled: true, config: { modelId: 'g' } }] } as any,
    })
    const d = await buildPrivacyDiagnostics(r)
    expect(d.destinations.map((x) => `${x.role}:${x.modelId}`)).toEqual(['candidate:a', 'routing-llm:judge', 'guardrail:g'])
    expect(d.destinations.every((x) => !x.eligible)).toBe(true)
  })

  it('the dedicated models of the rule for accessory requests are destinations, with their role, only when the rule serves with them (ROUT-1221)', async () => {
    seed({ a: undefined, d1: undefined, d2: undefined })
    const rule = { enabled: true, serveWith: 'models' as const, modelIds: ['d1', 'd2'] }
    const r = mk({ models: [{ modelId: 'a' }], privacyRequirements: { zeroRetention: true }, auxiliaryRequests: rule })
    const d = await buildPrivacyDiagnostics(r)
    expect(d.destinations.map((x) => `${x.role}:${x.modelId}:${x.eligible}`)).toEqual(['candidate:a:false', 'auxiliary-requests:d1:false', 'auxiliary-requests:d2:false'])
    for (const off of [{ ...rule, enabled: false }, { enabled: true, serveWith: 'client-model' as const }]) {
      expect((await buildPrivacyDiagnostics(mk({ models: [{ modelId: 'a' }], auxiliaryRequests: off }))).destinations.map((x) => x.role)).toEqual(['candidate'])
    }
  })

  it('guardrail judges are destinations only while the security switch is on (ROUT-924)', async () => {
    seed({ a: undefined, g: undefined })
    const guardrails = { rules: [{ id: 'x', type: 'topic', enabled: true, config: { modelId: 'g' } }] } as any
    const off = await buildPrivacyDiagnostics(mk({ models: [{ modelId: 'a' }], privacyRequirements: { zeroRetention: true }, guardrails, securityEnabled: false }))
    expect(off.destinations.map((x) => `${x.role}:${x.modelId}`)).toEqual(['candidate:a'])
  })

  it('call configuration: main model and reserves are destinations only while enabled; policy off = none', async () => {
    seed({ a: undefined, m: undefined, r1: undefined, r2: undefined })
    const callConfig = (over: object = {}, enabled = true) => ({ enabled, tiers: {}, policies: [{ type: 'llm', enabled: true, config: { model: 'm', fallbackModelIds: ['r1', 'r2'] }, ...over }] })
    const mkc = (cc: object) => mk({ models: [{ modelId: 'a' }], privacyRequirements: { zeroRetention: true }, callConfig: cc as any })
    const roles = async (r: RouterConfig) => (await buildPrivacyDiagnostics(r)).destinations.filter((x) => x.role === 'call-config').map((x) => x.modelId)
    expect(await roles(mkc(callConfig()))).toEqual(['m', 'r1', 'r2'])
    expect(await roles(mkc(callConfig({}, false)))).toEqual([])
    expect(await roles(mkc(callConfig({ enabled: false })))).toEqual([])
  })

  it('decision policy and decision-model ranking: their models are destinations, only while in use (ROUT-894)', async () => {
    seed({ a: undefined, p: undefined, p2: undefined, k: undefined })
    const decision = (enabled: boolean) => [{ type: 'decision', enabled, config: { mode: 'models', model: 'p', fallbackModelIds: ['p2'] } }]
    const mkd = (enabled: boolean, algorithm: string) => mk({ models: [{ modelId: 'a' }], policies: decision(enabled) as any, rankingAlgorithm: algorithm as any, rankingDecision: { model: 'k' } })
    const roles = async (r: RouterConfig) => (await buildPrivacyDiagnostics(r)).destinations.map((x) => `${x.role}:${x.modelId}`)
    expect(await roles(mkd(true, 'decision-model'))).toEqual(['candidate:a', 'decision-policy:p', 'decision-policy:p2', 'ranking-decision:k'])
    expect(await roles(mkd(false, 'default'))).toEqual(['candidate:a'])
  })

  it('orchestrator with the decision-model ranking: its own decision model is a destination (ROUT-894)', async () => {
    const cand = mk({ id: 'cand', models: [{ modelId: 'a' }] })
    const orch = mk({ id: 'orch', kind: 'orchestrator', models: [], candidates: [{ routerId: 'cand' }] as any, privacyRequirements: { zeroRetention: true }, rankingAlgorithm: 'decision-model', rankingDecision: { model: 'k' } })
    seed({ a: undefined, k: undefined }, [cand, orch])
    const d = await buildPrivacyDiagnostics(orch)
    expect(d.destinations.find((x) => x.role === 'ranking-decision')).toMatchObject({ modelId: 'k', eligible: false, reasons: ['retention_unknown'] })
  })

  it('flags a passthrough-kind router with the sentinel as unverifiable under active requirements', async () => {
    seed({})
    const r = mk({ kind: 'passthrough', models: [{ modelId: PASSTHROUGH_MODEL_ID }], privacyRequirements: { noTraining: true } })
    expect((await buildPrivacyDiagnostics(r)).passthrough).toEqual({ eligible: false, reason: 'passthrough_unverifiable' })
  })

  it('orchestrator: judges each candidate router under its own plus the orchestrator requirements', async () => {
    const cand = mk({ id: 'cand', models: [{ modelId: 'a' }] })
    const orch = mk({ id: 'orch', kind: 'orchestrator', models: [], candidates: [{ routerId: 'cand' }] as any, privacyRequirements: { zeroRetention: true } })
    seed({ a: undefined }, [cand, orch])
    const d = await buildPrivacyDiagnostics(orch)
    expect(d.destinations).toEqual([expect.objectContaining({ modelId: 'a', routerId: 'cand', eligible: false, reasons: ['retention_unknown'] })])
  })
})
