import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockRead, mockWrite, mockBackup, mockAudit } = vi.hoisted(() => ({ mockRead: vi.fn(), mockWrite: vi.fn(), mockBackup: vi.fn(), mockAudit: vi.fn() }))
vi.mock('./loader.js', () => ({ readConfig: mockRead, writeConfig: mockWrite }))
vi.mock('./backup.js', () => ({ backupConfigFile: mockBackup }))
vi.mock('../audit/logger.js', () => ({ logAudit: mockAudit }))

import { migrateOmniroute } from './migrate-omniroute.js'

const zero = { inputPerMillion: 0, outputPerMillion: 0 }
let store: Record<string, unknown[]>
const load = (connections: unknown[], instances: unknown[]) => {
  store = { connections, instances }
  mockRead.mockImplementation(async (t: string) => store[t])
  mockWrite.mockImplementation(async (t: string, v: unknown[]) => { store[t] = v })
}

describe('migrateOmniroute (ROUT-547)', () => {
  beforeEach(() => { mockRead.mockReset(); mockWrite.mockReset(); mockBackup.mockReset(); mockAudit.mockReset() })

  it('custom "OmniRoute" -> provider omniroute (id and credentials kept); other custom untouched; Ollama 0 stays free', async () => {
    load(
      [
        { id: 'c1', providerId: 'custom', providerName: 'OmniRoute', label: 'omni', endpoint: 'http://h:20128/v1', credentials: { apiKey: 'k' }, enabled: true },
        { id: 'c2', providerId: 'custom', providerName: 'deepseek', label: 'ds', credentials: {}, enabled: true },
        { id: 'c3', providerId: 'ollama', label: 'ol', credentials: {}, enabled: true },
      ],
      [
        { id: 'omniroute/auto', connectionId: 'c1', upstreamModelId: 'auto', cost: zero, contextWindow: 0 },
        { id: 'omniroute/paid', connectionId: 'c1', upstreamModelId: 'p', cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 0 },
        { id: 'ds/x', connectionId: 'c2', upstreamModelId: 'x', cost: zero, contextWindow: 0 },
        { id: 'llama', connectionId: 'c3', upstreamModelId: 'llama', cost: zero, contextWindow: 0 },
      ],
    )
    expect(await migrateOmniroute()).toBe(2)
    expect(store.connections![0]).toEqual({ id: 'c1', providerId: 'omniroute', label: 'omni', endpoint: 'http://h:20128/v1', credentials: { apiKey: 'k' }, enabled: true })
    expect(store.connections![1]).toMatchObject({ providerId: 'custom', providerName: 'deepseek' })
    expect(store.instances![0]).not.toHaveProperty('cost')
    expect(store.instances![1]).toHaveProperty('cost')
    expect(store.instances![2]).toHaveProperty('cost', zero)
    expect(store.instances![3]).toHaveProperty('cost', zero)
    expect(mockBackup).toHaveBeenCalledWith('connections', 'pre-omniroute')
    expect(mockBackup).toHaveBeenCalledWith('instances', 'pre-price-untracked')
    expect(mockAudit).toHaveBeenCalledTimes(1)
  })

  it('is idempotent: a second run changes and writes nothing', async () => {
    load([{ id: 'c1', providerId: 'omniroute', label: 'o', credentials: {}, enabled: true }], [{ id: 'omniroute/auto', connectionId: 'c1', upstreamModelId: 'auto', cost: zero, contextWindow: 0 }])
    expect(await migrateOmniroute()).toBe(1)
    mockWrite.mockClear(); mockBackup.mockClear(); mockAudit.mockClear()
    expect(await migrateOmniroute()).toBe(0)
    expect(mockWrite).not.toHaveBeenCalled()
    expect(mockBackup).not.toHaveBeenCalled()
  })

  it('an OmniRoute alias with a real price or cache rate keeps it', async () => {
    load([{ id: 'c1', providerId: 'omniroute', label: 'o', credentials: {}, enabled: true }], [
      { id: 'a', connectionId: 'c1', upstreamModelId: 'a', cost: { ...zero, cachePerMillion: 0 }, contextWindow: 0 },
    ])
    expect(await migrateOmniroute()).toBe(0)
  })
})
