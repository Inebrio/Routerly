/** RLY-629 — the installer writes the telemetry consent under the same file lock as the service. */
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'set-telemetry.mjs')
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function settingsFile(content: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rly629-')); dirs.push(d)
  const f = path.join(d, 'settings.json')
  fs.writeFileSync(f, content, { mode: 0o644 })
  return f
}
const run = (file: string) => new Promise<number | null>((resolve) => {
  spawn(process.execPath, [SCRIPT, file, 'abc'], { stdio: 'ignore' }).on('close', resolve)
})
const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf-8'))

describe('set-telemetry.mjs', () => {
  it('sets only telemetry, leaves the file 0600 and no temp file or lock behind', async () => {
    const f = settingsFile('{"port":3000}')
    expect(await run(f)).toBe(0)
    expect(read(f)).toEqual({ port: 3000, telemetry: { enabled: true, installId: 'abc' } })
    expect(fs.statSync(f).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(path.dirname(f))).toEqual(['settings.json'])
  })

  it('waits for a writer holding the lock and keeps what it saved', async () => {
    const f = settingsFile('{"port":3000}')
    const release = await lockfile.lock(f)
    const done = run(f)
    await new Promise((r) => setTimeout(r, 600))
    fs.writeFileSync(f, '{"port":3000,"defaultLanguage":"it"}')
    await release()
    expect(await done).toBe(0)
    expect(read(f)).toMatchObject({ defaultLanguage: 'it', telemetry: { enabled: true } })
  })

  it('writes nothing over invalid JSON or a missing file', async () => {
    const f = settingsFile('{broken')
    expect(await run(f)).toBe(1)
    expect(fs.readFileSync(f, 'utf-8')).toBe('{broken')
    const missing = path.join(path.dirname(f), 'none.json')
    expect(await run(missing)).toBe(1)
    expect(fs.existsSync(missing)).toBe(false)
  })

  // RLY-630
  const output = (file: string) => spawnSync(process.execPath, [SCRIPT, file, 'abc'], { encoding: 'utf-8' })

  it('already on: says so and leaves the file byte for byte, id and last ping included', () => {
    const before = '{"telemetry":{"enabled":true,"installId":"old","lastPingedVersion":"0.5.0"},"port":3000}'
    const f = settingsFile(before)
    expect(output(f)).toMatchObject({ status: 0, stdout: 'unchanged\n' })
    expect(fs.readFileSync(f, 'utf-8')).toBe(before)
  })

  it('turned off before: on again with the same id and last ping', () => {
    const f = settingsFile('{"telemetry":{"enabled":false,"installId":"old","lastPingedVersion":"0.5.0"}}')
    expect(output(f)).toMatchObject({ status: 0, stdout: 'enabled\n' })
    expect(read(f).telemetry).toEqual({ enabled: true, installId: 'old', lastPingedVersion: '0.5.0' })
  })

  it.skipIf(process.getuid?.() === 0)('folder that cannot be written: fails at once and leaves the file as it was', () => {
    const f = settingsFile('{"port":3000}')
    fs.chmodSync(path.dirname(f), 0o500)
    try {
      const started = Date.now()
      const r = output(f)
      expect(r.status).toBe(1)
      expect(r.stdout).toBe('')
      expect(r.stderr).toMatch(/EACCES/)
      expect(Date.now() - started).toBeLessThan(4000) // not the retries of the lock
      expect(fs.readFileSync(f, 'utf-8')).toBe('{"port":3000}')
    } finally { fs.chmodSync(path.dirname(f), 0o700) }
  })
})
