import { readdir } from 'node:fs/promises'
import type { RouterConfig } from '@routerly/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { initConfigDirs, readConfig, writeConfig } from './loader.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { migrateCacheInhibit } from './migrate-cache-inhibit.js'
import { logAudit } from '../audit/logger.js'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

const stored = (name: string, extra: Record<string, unknown> = {}) =>
  ({ id: name, name, tokens: [], members: [], models: [], ...extra }) as unknown as RouterConfig

const backups = async () => (await readdir(CONFIG_PATHS.config)).filter((f) => f.startsWith('routers.json.bak-pre-cache-inhibit-'))

describe('migrateCacheInhibit (ROUT-1149)', () => {
  beforeEach(async () => { await initConfigDirs() })

  it('drops the allow* fields whatever their value, inhibits nothing, keeps the rest and backs up once', async () => {
    await writeConfig('routers', [
      stored('both-true', { allowCacheRewrites: true, allowCostlierModels: true }),
      // What the 0.6.2 dashboard wrote on every save: not a choice of the operator.
      stored('both-false', { allowCacheRewrites: false, allowCostlierModels: false, keepModelInToolLoop: true }),
      stored('one', { allowCostlierModels: false }),
      stored('already', { inhibitCacheRewrites: true, allowCacheRewrites: true }),
      stored('untouched', { inhibitCostlierModels: true }),
      stored('plain'),
    ])
    const before = (await backups()).length

    expect(await migrateCacheInhibit()).toEqual(['both-true', 'both-false', 'one', 'already'])

    expect(await readConfig('routers')).toEqual([
      stored('both-true'),
      stored('both-false', { keepModelInToolLoop: true }),
      stored('one'),
      stored('already', { inhibitCacheRewrites: true }),
      stored('untouched', { inhibitCostlierModels: true }),
      stored('plain'),
    ])
    expect(await backups()).toHaveLength(before + 1)
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'config:migrate', details: { migration: 'cache-inhibit-rout-1149', routers: 4 } }))

    // A second start changes nothing and writes no backup.
    expect(await migrateCacheInhibit()).toEqual([])
    expect(await backups()).toHaveLength(before + 1)
  })

  it('does nothing on routers that never had the fields', async () => {
    await writeConfig('routers', [stored('plain')])
    const before = (await backups()).length
    expect(await migrateCacheInhibit()).toEqual([])
    expect(await backups()).toHaveLength(before)
  })
})
