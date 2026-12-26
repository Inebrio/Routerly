import { describe, it, expect, beforeEach } from 'vitest'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { logAudit } from './logger.js'

// Real-filesystem proof (RLY-632): every entry of audit.json is appended under the file lock.
const entry = (action: string) => ({ userId: 'u', email: 'u@x', endpoint: 'GET /', action, result: 'success' as const })

beforeEach(async () => {
  await initConfigDirs()
  await writeConfig('audit', [] as never)
})

describe('audit.json - concurrent writes', () => {
  it('keeps 50 entries logged at once, in the order they were logged', async () => {
    const ids = await Promise.all(Array.from({ length: 50 }, (_, i) => logAudit(entry(`a${i}`))))
    const written = await readConfig('audit')
    expect(written.map((e) => e.id)).toEqual(ids)
    expect(written.map((e) => e.action)).toEqual(Array.from({ length: 50 }, (_, i) => `a${i}`))
  })

  it('does not throw on a file that cannot be parsed, and leaves it as it is', async () => {
    await writeFile(CONFIG_PATHS.audit, '{ not json')
    await expect(logAudit(entry('x'))).resolves.toEqual(expect.any(String))
    expect(await readFile(CONFIG_PATHS.audit, 'utf-8')).toBe('{ not json')
  })

  it.skipIf(process.getuid?.() === 0)('does not throw when the file cannot be written', async () => {
    const dir = dirname(CONFIG_PATHS.audit)
    await chmod(dir, 0o500)
    try {
      await expect(logAudit(entry('x'))).resolves.toEqual(expect.any(String))
    } finally {
      await chmod(dir, 0o700)
    }
    expect(await readConfig('audit')).toEqual([])
  }, 60_000)
})
