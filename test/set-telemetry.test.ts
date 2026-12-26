/** RLY-629 — the installer writes the telemetry consent under the same file lock as the service. */
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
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
})
