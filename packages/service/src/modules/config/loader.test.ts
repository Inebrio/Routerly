import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('proper-lockfile', () => ({
  default: { lock: vi.fn() },
}))

vi.mock('../../lib/paths.js', () => ({
  CONFIG_PATHS: {
    base: '/test',
    config: '/test/config',
    data: '/test/data',
    settings: '/test/config/settings.json',
    models: '/test/config/models.json',
    routers: '/test/config/routers.json',
    users: '/test/config/users.json',
    roles: '/test/config/roles.json',
    modules: '/test/config/modules.json',
    profiles: '/test/config/profiles.json',
    spendLimits: '/test/config/spend-limits.json',
    usage: '/test/data/usage.ndjson',
    usageLegacyJson: '/test/data/usage.json',
    secret: '/test/config/secret',
    audit: '/test/data/audit.json',
  },
}))

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
  writeFile: vi.fn().mockResolvedValue(undefined),
  appendFile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
}))

import { readConfig, writeConfig, initConfigDirs, getOrCreateSecret, appendUsageRecord, effectivePort } from './loader.js'
import * as fs from 'node:fs/promises'
import lockfile from 'proper-lockfile'

const mockReadFile = vi.mocked(fs.readFile)
const mockWriteFile = vi.mocked(fs.writeFile)
const mockAppendFile = vi.mocked(fs.appendFile)
const mockRename = vi.mocked(fs.rename)
const mockUnlink = vi.mocked(fs.unlink)
const mockMkdir = vi.mocked(fs.mkdir)
const mockChmod = vi.mocked(fs.chmod)
const mockStat = vi.mocked(fs.stat)
const mockLock = vi.mocked(lockfile.lock)

afterEach(() => { vi.clearAllMocks() })

describe('initConfigDirs', () => {
  it('creates config and data directories', async () => {
    await initConfigDirs()
    expect(mockMkdir).toHaveBeenCalledWith('/test/config', { recursive: true })
    expect(mockMkdir).toHaveBeenCalledWith('/test/data', { recursive: true })
  })
})

describe('readConfig', () => {
  it('parses and returns existing JSON file', async () => {
    const models = [{ id: 'm1', name: 'M1' }]
    mockReadFile.mockResolvedValue(JSON.stringify(models) as any)
    const result = await readConfig('models')
    expect(result).toEqual(models)
  })

  it('returns default value and creates file when ENOENT', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValueOnce(err)
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    // Second readFile call (inside writeConfig) also fails → write initial file
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    const result = await readConfig('models')
    expect(Array.isArray(result)).toBe(true)
    expect((result as any[]).length).toBe(0)
  })

  it('has no spend limit by default (ROUT-1360)', async () => {
    mockReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    mockLock.mockResolvedValue(vi.fn().mockResolvedValue(undefined))
    expect(await readConfig('spendLimits')).toEqual([])
  })

  it('returns default IN MEMORY for a persistently-empty file and NEVER writes (data-loss guard)', async () => {
    // File exists but reads empty on every attempt (initial + 2 retries).
    mockReadFile.mockResolvedValue('   ' as any) // empty/whitespace, always
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)

    const result = await readConfig('routers')

    expect(Array.isArray(result)).toBe(true)
    expect((result as any[]).length).toBe(0)
    // The wipe bug: a transient empty read must NOT persist anything.
    expect(mockWriteFile).not.toHaveBeenCalled()
    expect(mockRename).not.toHaveBeenCalled()
    expect(mockLock).not.toHaveBeenCalled()
  })

  it('rides out a transient empty read: returns the populated data on retry, no write', async () => {
    // First read observes the truncation window (empty); a retry sees the
    // fully-written file. Must return the real data and never persist a default.
    const routers = [{ id: 'p1', name: 'Real' }]
    mockReadFile
      .mockResolvedValueOnce('' as any)                       // racing writer mid-rename
      .mockResolvedValueOnce(JSON.stringify(routers) as any) // rename completed
    const result = await readConfig('routers')

    expect(result).toEqual(routers)
    expect(mockWriteFile).not.toHaveBeenCalled()
    expect(mockRename).not.toHaveBeenCalled()
  })

  it('rethrows non-ENOENT errors', async () => {
    mockReadFile.mockRejectedValue(new Error('permission denied'))
    await expect(readConfig('models')).rejects.toThrow('permission denied')
  })

  it('seeds an empty modules default (all modules always active) on first run', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValueOnce(err)
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    const result = await readConfig('modules')
    expect(result).toEqual([])
  })

  it('returns default settings when settings file missing', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValueOnce(err)
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    const result = await readConfig('settings')
    expect((result as any).port).toBe(3000)
  })

  it('a fresh install writes the usage retention default into settings.json (ROUT-1005)', async () => {
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    mockLock.mockResolvedValue(vi.fn().mockResolvedValue(undefined))
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    const result = await readConfig('settings') as any
    expect(result.usageRetention).toEqual({ maxAgeDays: 366, maxSizeMb: 500 })
    const seed = mockWriteFile.mock.calls.find(c => String(c[0]) === '/test/config/settings.json')
    expect(JSON.parse(seed![1] as string).usageRetention).toEqual({ maxAgeDays: 366, maxSizeMb: 500 })
  })

  it('an existing settings.json without usageRetention keeps none: the default is not applied to old installs (ROUT-1005)', async () => {
    mockReadFile.mockResolvedValueOnce(JSON.stringify({ port: 4000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info', publicUrl: 'http://x', channel: 'latest' }))

    const result = await readConfig('settings') as any
    expect(result.port).toBe(4000)
    expect(result.usageRetention).toBeUndefined()
  })

  it('returns empty profiles array on first run and round-trips through writeConfig', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValueOnce(err)
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    const result = await readConfig('profiles')
    expect(Array.isArray(result)).toBe(true)
    expect((result as any[]).length).toBe(0)

    // Verify writeConfig was called with the profiles path
    const writeCall = mockWriteFile.mock.calls.find(c => String(c[0]) === '/test/config/profiles.json')
    expect(writeCall).toBeDefined()
    expect(writeCall![1]).toBe(JSON.stringify([], null, 2))
  })
})

describe('writeConfig', () => {
  it('writes to a temp file then renames over the target (atomic publish)', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)

    const models = [{ id: 'm1' }]
    await writeConfig('models', models as any)

    expect(mockLock).toHaveBeenCalled()
    // The final content is written to a temp sibling, never directly to the target.
    const publishWrite = mockWriteFile.mock.calls.find(c => c[1] === JSON.stringify(models, null, 2))
    expect(publishWrite).toBeDefined()
    const tmpPath = String(publishWrite![0])
    expect(tmpPath).toMatch(/^\/test\/config\/models\.json\.tmp-/)
    // The target is never the destination of a direct content writeFile (only via rename).
    expect(mockWriteFile.mock.calls.some(c => c[0] === '/test/config/models.json' && c[1] === JSON.stringify(models, null, 2))).toBe(false)
    // rename publishes temp → target atomically.
    expect(mockRename).toHaveBeenCalledWith(tmpPath, '/test/config/models.json')
    expect(releaseFn).toHaveBeenCalled()
  })

  it('the target is never observed truncated: no empty string is ever written to it', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)

    await writeConfig('routers', [{ id: 'p1' }] as any)

    // No writeFile call ever puts '' or '{}' (truncated/placeholder) onto the real target path.
    const badTargetWrite = mockWriteFile.mock.calls.find(
      c => c[0] === '/test/config/routers.json' && (c[1] === '' || c[1] === '{}'),
    )
    expect(badTargetWrite).toBeUndefined()
  })

  it('releases lock and cleans up the temp file if the write fails', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)
    mockWriteFile.mockRejectedValueOnce(new Error('disk full'))

    await expect(writeConfig('models', [] as any)).rejects.toThrow('disk full')
    expect(releaseFn).toHaveBeenCalled()
    // temp file cleaned up on failure (rename never ran)
    expect(mockUnlink).toHaveBeenCalledTimes(1)
    expect(String(mockUnlink.mock.calls[0]![0])).toMatch(/\/test\/config\/models\.json\.tmp-/)
    expect(mockRename).not.toHaveBeenCalled()
  })

  it('swallows a temp-cleanup failure and still surfaces the original write error', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)
    mockWriteFile.mockRejectedValueOnce(new Error('disk full'))
    mockUnlink.mockRejectedValueOnce(new Error('temp already gone')) // cleanup itself fails

    // The original write error wins; the cleanup failure is swallowed.
    await expect(writeConfig('models', [] as any)).rejects.toThrow('disk full')
    expect(releaseFn).toHaveBeenCalled()
  })

  it('creates initial file with the typed default (not "{}") when it does not exist', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockRejectedValueOnce(new Error('ENOENT')) // first read fails → create initial

    await writeConfig('models', [] as any)
    // Seed write uses the correct empty default for an array config, not '{}'.
    // 'models' is a SECRET_KEYS entry, so the seed is written 0600 from the start.
    expect(mockWriteFile).toHaveBeenCalledWith(
      '/test/config/models.json',
      JSON.stringify([], null, 2),
      { encoding: 'utf-8', mode: 0o600 },
    )
  })

  it('preserves a general-tier file\'s existing mode across writes (RTR-08 durability)', async () => {
    // 'audit' is a GENERAL_KEYS entry, externally chmod\'d 0600 (e.g. by
    // permission-guard's fixPermissions()) before this write runs.
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)
    mockStat.mockResolvedValueOnce({ mode: 0o100600 } as any)

    await writeConfig('audit', [] as any)

    expect(mockStat).toHaveBeenCalledWith('/test/data/audit.json')
    const publishWrite = mockWriteFile.mock.calls.find(c => c[1] === JSON.stringify([], null, 2))
    expect(publishWrite).toBeDefined()
    expect(publishWrite![2]).toEqual({ encoding: 'utf-8', mode: 0o600 })
  })

  it('a fresh general-tier file with no prior mode is still created successfully', async () => {
    // No existing file → stat rejects ENOENT (default mock) → no mode forced.
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)

    await expect(writeConfig('audit', [] as any)).resolves.toBeUndefined()

    const publishWrite = mockWriteFile.mock.calls.find(c => c[1] === JSON.stringify([], null, 2))
    expect(publishWrite).toBeDefined()
    expect(publishWrite![2]).toEqual({ encoding: 'utf-8' })
  })

  it('still forces 0600 on a SECRET_KEYS file regardless of its current on-disk mode', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)
    mockReadFile.mockResolvedValue('[]' as any)
    // Even if stat somehow reported something looser, secret tier is always 0600.
    mockStat.mockResolvedValueOnce({ mode: 0o100644 } as any)

    await writeConfig('models', [] as any)

    // stat is not even consulted for SECRET_KEYS — mode is forced unconditionally.
    expect(mockStat).not.toHaveBeenCalled()
    const publishWrite = mockWriteFile.mock.calls.find(c => c[1] === JSON.stringify([], null, 2))
    expect(publishWrite![2]).toEqual({ encoding: 'utf-8', mode: 0o600 })
  })

  it('rethrows when lock acquisition fails and does not publish', async () => {
    mockLock.mockRejectedValue(new Error('lock failed'))
    mockReadFile.mockResolvedValue('[]' as any)

    await expect(writeConfig('models', [] as any)).rejects.toThrow('lock failed')
    // lock never acquired → no rename publish; temp cleanup runs in the catch.
    expect(mockRename).not.toHaveBeenCalled()
  })
})

describe('appendUsageRecord', () => {
  it('skips write when ROUTERLY_SKIP_TRACKING is set', async () => {
    const orig = process.env['ROUTERLY_SKIP_TRACKING']
    process.env['ROUTERLY_SKIP_TRACKING'] = '1'
    try {
      await appendUsageRecord({ id: 'skip-test' } as any)
      expect(mockWriteFile).not.toHaveBeenCalled()
    } finally {
      if (orig === undefined) delete process.env['ROUTERLY_SKIP_TRACKING']
      else process.env['ROUTERLY_SKIP_TRACKING'] = orig
    }
  })

  it('appends the new record without ever reading existing content (AC2)', async () => {
    const releaseFn = vi.fn().mockResolvedValue(undefined)
    mockLock.mockResolvedValue(releaseFn)

    const newRecord = { id: 'r2', timestamp: new Date().toISOString() } as any
    await appendUsageRecord(newRecord)

    // Append never reads/parses the file's prior content — cost does not grow with history.
    expect(mockReadFile).not.toHaveBeenCalled()
    expect(mockAppendFile).toHaveBeenCalledWith(
      '/test/data/usage.ndjson',
      expect.stringContaining(JSON.stringify(newRecord)),
      'utf-8',
    )
  })
})

describe('getOrCreateSecret', () => {
  it('returns existing secret from file', async () => {
    mockReadFile.mockResolvedValue('existing-secret\n' as any)
    const secret = await getOrCreateSecret()
    expect(secret).toBe('existing-secret')
  })

  it('generates and stores new secret when file does not exist', async () => {
    const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    mockReadFile.mockRejectedValue(err)

    const secret = await getOrCreateSecret()
    expect(secret).toMatch(/^[a-f0-9]{64}$/)
    expect(mockWriteFile).toHaveBeenCalledWith(
      '/test/config/secret',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.objectContaining({ encoding: 'utf-8' }),
    )
    expect(mockChmod).toHaveBeenCalledWith('/test/config/secret', 0o600)
  })

  it('rethrows non-ENOENT errors', async () => {
    mockReadFile.mockRejectedValue(new Error('access denied'))
    await expect(getOrCreateSecret()).rejects.toThrow('access denied')
  })
})

describe('effectivePort (ROUT-323)', () => {
  afterEach(() => { delete process.env['ROUTERLY_PORT'] })
  it('uses settings port when ROUTERLY_PORT is unset', () => {
    expect(effectivePort({ port: 3000 })).toBe(3000)
  })
  it('ROUTERLY_PORT overrides settings port', () => {
    process.env['ROUTERLY_PORT'] = '3917'
    expect(effectivePort({ port: 3000 })).toBe(3917)
  })
  it.each(['abc', '0', '70000', '1.5', ''])('ignores invalid value %j', (v) => {
    process.env['ROUTERLY_PORT'] = v
    expect(effectivePort({ port: 3000 })).toBe(3000)
  })
})

describe('appendUsageRecords failure', () => {
  it('logs and resolves when the usage write fails (no unhandled rejection)', async () => {
    mockLock.mockRejectedValue(Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' }))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(appendUsageRecord({ id: 'r3', timestamp: new Date().toISOString() } as any)).resolves.toBeUndefined()
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('failed to write 1 usage record'))
    } finally {
      spy.mockRestore()
    }
  })
})
