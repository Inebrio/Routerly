import { PROVIDERS } from '@routerly/shared'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '../../../../..')
const read = (p: string): string => readFileSync(join(root, p), 'utf8')

// A policy is one file in policies/ that is not a helper or a test.
const policies = readdirSync(join(here, 'policies'))
  .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && !['scoring.ts', 'types.ts', 'quota-throttle-math.ts'].includes(f))
  .map(f => f.replace(/\.ts$/, ''))
  .sort()

describe('README and docs intro stay aligned with the product', () => {
  const readme = read('README.md')
  const intro = read('docs/intro.md')

  it('README and docs intro state the policy count; intro names every policy', () => {
    expect(readme).toContain(`${policies.length} composable policies`)
    expect(intro).toContain(`${policies.length} routing policies`)
    for (const p of policies) expect(intro).toContain(`\`${p}\``)
  })

  it('docs/concepts/routing.md documents every policy', () => {
    const routing = read('docs/concepts/routing.md')
    for (const p of policies) expect(routing).toContain(`\`${p}\``)
  })

  it.each([['README.md', readme], ['docs/intro.md', intro]])('%s has no removed commands', (_name, text) => {
    expect(text).not.toMatch(/routerly project /)
  })

  it('both comparison tables carry the same last-verified date', () => {
    const date = /Verified on (\d{4}-\d{2}-\d{2})/
    expect(readme.match(date)?.[1]).toBeTruthy()
    expect(readme.match(date)?.[1]).toBe(intro.match(date)?.[1])
  })

  it('README asks for help only after the quick proof and in its own section', () => {
    const star = readme.indexOf('star on GitHub')
    expect(star).toBeGreaterThan(readme.indexOf('## Quick proof'))
    expect(star).toBeLessThan(readme.indexOf('## Three recipes'))
    const help = readme.indexOf('## Help the project')
    expect(help).toBeGreaterThan(readme.indexOf('## Known limits'))
    expect(help).toBeLessThan(readme.indexOf('## License'))
    expect(readme).toContain('https://github.com/Inebrio/Routerly/issues/new/choose')
  })

  it.each(['README.md', 'CONTRIBUTING.md'])('%s relative links point to existing files', f => {
    const links = [...read(f).matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map(m => m[1]!).filter(l => !/^https?:/.test(l))
    expect(links.length).toBeGreaterThan(0)
    for (const l of links) expect(() => statSync(join(root, l)), l).not.toThrow()
  })

  it.each([['README.md', readme], ['docs/intro.md', intro]])('%s pins the installer to a 0.6.x version', (_name, text) => {
    const pins = [...text.matchAll(/(?:--version|-Version) (v\d+\.\d+\.\d+)/g)].map(m => m[1]!)
    expect(pins.length).toBeGreaterThanOrEqual(1)
    for (const v of pins) expect(v).toMatch(/^v0\.6\./)
  })

  it('Docker examples use a pinned image tag, never :latest', () => {
    for (const f of ['docs/getting-started/installation.md', 'docs/guides/self-hosting.md']) {
      const text = read(f)
      expect(text).not.toMatch(/inebrio\/routerly:latest/)
      expect(text).toMatch(/inebrio\/routerly:v0\.\d+\.\d+/)
    }
  })
  it('CLI help lists every registered provider id', () => {
    const registry = read('packages/service/src/modules/provider/registry.ts')
    const hosted: string[] = /for \(const id of \[([^\]]+)\]/.exec(registry)?.[1]?.match(/'([a-z0-9-]+)'/g)?.map(s => s.slice(1, -1)) ?? []
    expect(hosted.length).toBeGreaterThan(0)
    const ids = [...registry.matchAll(/contribute\(\{ id: '([a-z0-9-]+)'/g)].map(m => m[1] ?? '').filter(id => id && !id.endsWith('-web'))
    // The CLI help is built from PROVIDERS (ROUT-634): every registered id must be in it.
    for (const id of [...ids, ...hosted]) expect(PROVIDERS as readonly string[], id).toContain(id)
  })
})

describe('fallbackStrategy docs describe live behaviour (ROUT-682)', () => {
  it.each(['README.md', 'docs/service/routing-engine.md'])('%s no longer claims fallback is not wired', (p) => {
    expect(read(p)).not.toMatch(/no live fallback wiring|not applied to retries/i)
  })

  it('routing-engine names all three strategies', () => {
    for (const s of ['next-best', 'retry-after-cooldown', 'abort']) expect(read('docs/service/routing-engine.md')).toContain(s)
  })
})
