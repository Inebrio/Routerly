import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('backupConfigFile', () => {
  it('copies the file next to itself, and returns undefined when it does not exist', async () => {
    const home = mkdtempSync(join(tmpdir(), 'rly-backup-'))
    vi.stubEnv('ROUTERLY_HOME', home)
    vi.resetModules()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(home, 'config'), { recursive: true })
    const { backupConfigFile } = await import('./backup.js')
    expect(await backupConfigFile('routers')).toBeUndefined()
    writeFileSync(join(home, 'config', 'routers.json'), '[1]')
    const target = await backupConfigFile('routers')
    expect(target).toMatch(/routers\.json\.bak-/)
    expect(existsSync(target!)).toBe(true)
    expect(readFileSync(target!, 'utf8')).toBe('[1]')
    vi.unstubAllEnvs()
  })
})
