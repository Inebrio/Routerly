import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rtr-mig-'))
  process.env['ROUTERLY_HOME'] = home
  const { vi } = await import('vitest')
  vi.resetModules()
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

const router = (exceptions?: unknown[]) => ({ id: 'r1', name: 'R', kind: 'passthrough', tokens: [], members: [], policies: [], models: [{ modelId: '__passthrough__' }, { modelId: 'm1' }], ...(exceptions ? { exceptions } : {}) })

describe('migrateExceptionIds', () => {
  it('assigns ids in order, backs up first, and is a no-op on the second run', async () => {
    const { writeConfig, readConfig } = await import('../config/loader.js')
    const { migrateExceptionIds } = await import('./passthrough-exceptions-migrate.js')
    await writeConfig('routers', [router([{ match: 'a', targetModelId: 'm1' }, { id: 'x', match: 'b', targetModelId: 'm1' }, { match: 'c', targetModelId: 'm1' }]), router()] as never)

    expect(await migrateExceptionIds()).toBe(2)
    const after = (await readConfig('routers'))[0]!.exceptions!
    expect(after.map((e) => e.match)).toEqual(['a', 'b', 'c'])
    expect(after[1]!.id).toBe('x')
    expect(new Set(after.map((e) => e.id)).size).toBe(3)
    const backups = (await readdir(join(home, 'config'))).filter((f) => f.includes('.bak-pre-exception-ids-'))
    expect(backups).toHaveLength(1)
    expect(JSON.parse(await readFile(join(home, 'config', backups[0]!), 'utf-8'))[0].exceptions[0].id).toBeUndefined()

    const snapshot = JSON.stringify(await readConfig('routers'))
    expect(await migrateExceptionIds()).toBe(0)
    expect(JSON.stringify(await readConfig('routers'))).toBe(snapshot)
    expect((await readdir(join(home, 'config'))).filter((f) => f.includes('.bak-'))).toHaveLength(1)
  })
})
