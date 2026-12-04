import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { RouterConfig } from '@routerly/shared'

const { store, mockWrite, mockBackup, mockAudit } = vi.hoisted(() => ({
  store: { routers: [] as unknown[], profiles: [] as unknown[] },
  mockWrite: vi.fn(),
  mockBackup: vi.fn(),
  mockAudit: vi.fn(),
}))
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (key: 'routers' | 'profiles') => structuredClone(store[key] ?? [])),
  writeConfig: mockWrite,
}))
vi.mock('../../config/backup.js', () => ({ backupConfigFile: mockBackup }))
vi.mock('../../audit/logger.js', () => ({ logAudit: mockAudit }))

import { migrateOrchestratorProfile } from './migrate-orchestrator-profile.js'

const router = (id: string, extra: Partial<RouterConfig> = {}): RouterConfig =>
  ({ id, name: id, tokens: [], members: [], models: [], ...extra }) as RouterConfig
const orch = (id: string, extra: Partial<RouterConfig> = {}) => router(id, { kind: 'orchestrator', ...extra })

const profile = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind: 'routing', version: 1, label: id, builtin: false, policies: [], selector: 'argmax', fallbackStrategy: 'next-best', ...extra })

const stored = (id: string) => (store.routers as RouterConfig[]).find(r => r.id === id)!
const logs = () => vi.mocked(console.log).mock.calls.map(c => String(c[0]))

beforeEach(() => {
  store.routers = []
  store.profiles = []
  mockWrite.mockReset().mockImplementation(async (key: 'routers', value: unknown[]) => { store[key] = value })
  mockBackup.mockReset()
  mockAudit.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {}).mockClear()
})

describe('migrateOrchestratorProfile (ROUT-937)', () => {
  it('removes routingProfileId and profileId from orchestrators only, with backup, log and audit', async () => {
    const own = { policies: [{ type: 'health' as const, enabled: false }], rankingAlgorithm: 'default' as const }
    store.routers = [
      orch('a', { routingProfileId: 'auto', ...own }),
      orch('b', { profileId: 'fast' }),
      orch('c', { routingProfileId: 'gone' }),
      orch('d'),
      router('plain', { routingProfileId: 'auto' }),
      router('pass', { kind: 'passthrough', routingProfileId: 'auto' }),
    ]

    expect(await migrateOrchestratorProfile()).toBe(3)
    expect(stored('a')).toEqual(orch('a', own))
    expect(stored('b')).toEqual(orch('b'))
    expect(stored('c')).toEqual(orch('c'))
    expect(stored('plain').routingProfileId).toBe('auto')
    expect(stored('pass').routingProfileId).toBe('auto')
    expect(mockBackup).toHaveBeenCalledWith('routers', 'pre-orchestrator-profile')
    expect(mockBackup.mock.invocationCallOrder[0]!).toBeLessThan(mockWrite.mock.invocationCallOrder[0]!)
    expect(logs()).toHaveLength(3)
    expect(logs()[2]).toContain('removed routing profile "gone" from orchestrator "c"')
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'config:migrate',
      details: expect.objectContaining({ migration: 'orchestrator-routing-profile-rout-937', orchestrators: expect.arrayContaining([{ routerId: 'b', profileId: 'fast', privacy: 'none', traceContentDropped: false }]) }),
    }))
  })

  it('merges active privacy requirements when the orchestrator makes calls of its own, strictest wins', async () => {
    store.profiles = [profile('p', { privacyRequirements: { noTraining: true, regions: ['eu', 'us'] } })]
    store.routers = [
      orch('decides', { routingProfileId: 'p', rankingAlgorithm: 'decision-model', privacyRequirements: { zeroRetention: true, regions: ['eu'] } }),
      orch('guards', { routingProfileId: 'p', securityEnabled: true }),
    ]

    await migrateOrchestratorProfile()
    expect(stored('decides').privacyRequirements).toEqual({ zeroRetention: true, noTraining: true, regions: ['eu'] })
    expect(stored('guards').privacyRequirements).toEqual({ noTraining: true, regions: ['eu', 'us'] })
    expect(logs()[0]).toContain('they also apply to its candidate routers')
  })

  it('does not copy privacy requirements that acted on nothing, nor inactive ones', async () => {
    store.profiles = [
      profile('p', { privacyRequirements: { noTraining: true } }),
      profile('off', { privacyRequirements: { noTraining: false } }),
    ]
    store.routers = [orch('quiet', { routingProfileId: 'p', securityEnabled: false }), orch('idle', { routingProfileId: 'off', securityEnabled: true })]

    await migrateOrchestratorProfile()
    expect(stored('quiet')).not.toHaveProperty('privacyRequirements')
    expect(stored('idle')).not.toHaveProperty('privacyRequirements')
    expect(logs()[0]).toContain('not copied')
    expect(logs()[1]).not.toContain('privacy')
  })

  it('says so when the two region lists have nothing in common (fail closed)', async () => {
    store.profiles = [profile('p', { privacyRequirements: { regions: ['us'] } })]
    store.routers = [orch('a', { routingProfileId: 'p', securityEnabled: true, privacyRequirements: { regions: ['eu'] } })]

    await migrateOrchestratorProfile()
    expect(stored('a').privacyRequirements).toEqual({ regions: [] })
    expect(logs()[0]).toContain('nothing in common')
  })

  it('does not carry the content capture of the profile over', async () => {
    store.profiles = [profile('p', { traceContent: true })]
    store.routers = [orch('a', { routingProfileId: 'p' })]

    await migrateOrchestratorProfile()
    expect(stored('a')).not.toHaveProperty('traceContent')
    expect(logs()[0]).toContain('trace content capture is not carried over')
  })

  it('is idempotent: a second run writes nothing and makes no backup', async () => {
    store.routers = [orch('a', { routingProfileId: 'auto' })]
    await migrateOrchestratorProfile()
    mockWrite.mockClear()
    mockBackup.mockClear()
    mockAudit.mockClear()

    expect(await migrateOrchestratorProfile()).toBe(0)
    expect(mockWrite).not.toHaveBeenCalled()
    expect(mockBackup).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })
})
