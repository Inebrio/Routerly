import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { UsageRecord } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { readUsageNdjson, rewriteUsageRecords } from '../config/usageNdjson.js'
import { backupConfigFile } from '../config/backup.js'
import { migrateExperimentAttribution } from './attribution-migration.js'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../config/usageNdjson.js', () => ({ readUsageNdjson: vi.fn(), rewriteUsageRecords: vi.fn() }))
vi.mock('../config/backup.js', () => ({ backupConfigFile: vi.fn().mockResolvedValue('/tmp/usage.ndjson.bak') }))

const mockReadConfig = vi.mocked(readConfig)
const mockReadUsage = vi.mocked(readUsageNdjson)
const mockRewrite = vi.mocked(rewriteUsageRecords)
const mockBackup = vi.mocked(backupConfigFile)

const experiments = [{
  id: 'exp-1', name: 'E', status: 'running',
  variants: [
    { id: 'v-oauth', routerId: 'router-a' },
    { id: 'v-key', routerId: 'router-b' },
  ],
  tokens: [{ id: 'tok-exp', token: 'secret', name: 'exp token', models: [], labels: [], tags: {}, scopes: [], createdAt: '' }],
}, {
  id: 'exp-2', name: 'Ambiguous', status: 'running',
  variants: [{ id: 'v-x1', routerId: 'shared' }, { id: 'v-x2', routerId: 'shared' }],
  tokens: [{ id: 'tok-amb', token: 'secret2', name: 'amb', models: [], labels: [], tags: {}, scopes: [], createdAt: '' }],
}]

function rec(over: Partial<UsageRecord>): UsageRecord {
  return { id: 'r', timestamp: '2026-12-01T00:00:00.000Z', routerId: 'router-a', modelId: 'm', inputTokens: 1, outputTokens: 1, cost: null, latencyMs: 1, outcome: 'success', callType: 'completion', requestType: 'chat', ...over } as UsageRecord
}

/** Runs the rewrite the way the real one does: select and edit over the given records. */
function applyRewrite(records: UsageRecord[]): void {
  mockRewrite.mockImplementation(async (select, edit) => records.filter(select).map(edit).length)
}

describe('migrateExperimentAttribution (ROUT-1121)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockReadConfig.mockResolvedValue(experiments as never)
  })

  it('attributes a record of an experiment token to the one variant on its router', async () => {
    const records = [rec({ id: 'a', tokenId: 'tok-exp', routerId: 'router-a' })]
    mockReadUsage.mockResolvedValue(records)
    applyRewrite(records)
    const result = await migrateExperimentAttribution()
    expect(result).toEqual({ attributed: 1, left: 0, backup: '/tmp/usage.ndjson.bak' })
    expect(mockBackup).toHaveBeenCalledWith('usage', 'experiment-attribution-rout-1038')
    const edited = mockRewrite.mock.calls[0]![1](records[0]!)!
    expect(edited.experimentId).toBe('exp-1')
    expect(edited.experimentVariantId).toBe('v-oauth')
  })

  it('uses the orchestrator when the record went through one', async () => {
    const records = [rec({ id: 'o', tokenId: 'tok-exp', routerId: 'candidate', orchestratorId: 'router-b' })]
    mockReadUsage.mockResolvedValue(records)
    applyRewrite(records)
    await migrateExperimentAttribution()
    const edited = mockRewrite.mock.calls[0]![1](records[0]!)!
    expect(edited.experimentVariantId).toBe('v-key')
  })

  it('leaves a record whose variant is not unique as it was, and never guesses', async () => {
    const records = [rec({ id: 'amb', tokenId: 'tok-amb', routerId: 'shared' })]
    mockReadUsage.mockResolvedValue(records)
    const result = await migrateExperimentAttribution()
    expect(result).toEqual({ attributed: 0, left: 1 })
    expect(mockBackup).not.toHaveBeenCalled()
    expect(mockRewrite).not.toHaveBeenCalled()
  })

  it('keeps router tokens and records that already carry an experiment untouched', async () => {
    const records = [
      rec({ id: 'router', tokenId: 'tok-router', routerId: 'router-a' }),
      rec({ id: 'done', tokenId: 'tok-exp', routerId: 'router-a', experimentId: 'exp-1', experimentVariantId: 'v-oauth' }),
      rec({ id: 'none', routerId: 'router-a' }),
    ]
    mockReadUsage.mockResolvedValue(records)
    const result = await migrateExperimentAttribution()
    expect(result).toEqual({ attributed: 0, left: 0 })
    expect(mockRewrite).not.toHaveBeenCalled()
  })

  it('is a no-op on a second run: the attributed records no longer match', async () => {
    const records = [rec({ id: 'a', tokenId: 'tok-exp', routerId: 'router-a' })]
    mockReadUsage.mockResolvedValue(records)
    applyRewrite(records)
    await migrateExperimentAttribution()
    const after = [{ ...records[0]!, experimentId: 'exp-1', experimentVariantId: 'v-oauth' }]
    mockReadUsage.mockResolvedValue(after)
    vi.clearAllMocks()
    mockReadConfig.mockResolvedValue(experiments as never)
    const second = await migrateExperimentAttribution()
    expect(second).toEqual({ attributed: 0, left: 0 })
    expect(mockBackup).not.toHaveBeenCalled()
  })

  it('does nothing when no experiment has a token', async () => {
    mockReadConfig.mockResolvedValue([{ ...experiments[0]!, tokens: [] }] as never)
    const result = await migrateExperimentAttribution()
    expect(result).toEqual({ attributed: 0, left: 0 })
    expect(mockReadUsage).not.toHaveBeenCalled()
  })
})
