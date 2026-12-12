import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rtr-mct-'))
  process.env['ROUTERLY_HOME'] = home
  const { vi } = await import('vitest')
  vi.resetModules()
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

const router = (id: string, config?: unknown) => ({ id, name: id, kind: 'router', tokens: [], members: [], models: [], policies: [{ type: 'llm', enabled: true, ...(config ? { config } : {}) }] })

describe('migrateMemoryCacheTtl', () => {
  it('removes an invalid value, keeps valid and absent ones, then is a no-op', async () => {
    const { writeConfig, readConfig } = await import('../config/loader.js')
    const { migrateMemoryCacheTtl } = await import('./memory-cache-ttl-migrate.js')
    await writeConfig('routers', [router('a', { memoryCacheTtl: '2h', memoryCount: 3 }), router('b', { memoryCacheTtl: '1h' }), router('c')] as never)

    expect(await migrateMemoryCacheTtl()).toBe(1)
    const after = await readConfig('routers')
    expect((after[0] as never as { policies: { config: object }[] }).policies[0]!.config).toEqual({ memoryCount: 3 })
    expect((after[1] as never as { policies: { config: object }[] }).policies[0]!.config).toEqual({ memoryCacheTtl: '1h' })
    expect((await readdir(join(home, 'config'))).filter((f) => f.includes('.bak-pre-memory-cache-ttl-'))).toHaveLength(1)

    expect(await migrateMemoryCacheTtl()).toBe(0)
    expect((await readdir(join(home, 'config'))).filter((f) => f.includes('.bak-'))).toHaveLength(1)
  })
})
