import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const version = (p: string): string => JSON.parse(readFileSync(p, 'utf-8')).version

describe('product version stamp', () => {
  it('root and every workspace package.json carry the same version', () => {
    const root = version('package.json')
    for (const pkg of ['shared', 'service', 'cli', 'dashboard']) {
      expect(version(`packages/${pkg}/package.json`), pkg).toBe(root)
    }
  })

  it('module manifests match the service version', () => {
    expect(() => execFileSync('node', ['scripts/sync-module-versions.mjs', '--check'], { stdio: 'pipe' })).not.toThrow()
  })

  it('README and docs pin the current version in install/Docker examples', () => {
    const root = version('package.json')
    // Illustrative placeholders (installation.md --version v0.2.0, releasing.md) are out of scope.
    const files = ['README.md', 'docs/intro.md', 'docs/getting-started/quick-start.md', 'docs/guides/self-hosting.md']
    const re = /(?:--version |-Version |inebrio\/routerly:)v(\d+\.\d+\.\d+)\b/gi
    const image = /inebrio\/routerly:v(\d+\.\d+\.\d+)\b/g
    for (const m of readFileSync('docs/getting-started/installation.md', 'utf-8').matchAll(image)) expect(m[1]).toBe(root)
    for (const f of files) {
      for (const m of readFileSync(f, 'utf-8').matchAll(re)) expect(m[1], f).toBe(root)
    }
  })
})
