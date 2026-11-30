import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** `source === 'oidc'` is the pre-migration value: only isSsoAccount/ssoProviderIdOf (shared) and the migration may look at it. */
describe('one place recognises SSO accounts', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [] })
  it("no `source === 'oidc'` in service sources outside the migration", () => {
    const bad = walk(join(__dirname, '../..')).filter((f) => !f.endsWith('sso/migrate.ts')).filter((f) => /source\s*[!=]==?\s*'oidc'/.test(readFileSync(f, 'utf8')))
    expect(bad).toEqual([])
  })
})
