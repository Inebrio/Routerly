/**
 * Unstable release documentation (`scripts/docs-prerelease.mjs`, ROUT-977).
 *
 * Runs the real script against a throwaway git repository under the OS temp
 * directory: a bare "origin" with release tags, and a worktree-like repo
 * whose docs/ differ from every tag. `scripts/docs-version.mjs` is replaced by
 * a stub that only records the cut, so the suite stays fast; the real
 * Docusaurus cut is covered by the documentation build (see QUALITY-DEBT).
 *
 * Also checks the docs-deploy workflow order: layer, prerelease, build.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const REAL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'docs-prerelease.mjs')

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.test',
}

// Stub of docs-version.mjs: same refusal and output layout, no Docusaurus.
const DOCS_VERSION_STUB = `#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const website = path.join(root, 'website');
const version = process.argv[2];
if (process.env.STUB_CUT_FAIL) { process.stderr.write('stub: cut failed\\n'); process.exit(1); }
const versionsPath = path.join(website, 'versions.json');
const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf-8'));
if (versions.includes(version)) process.exit(1);
fs.cpSync(path.join(root, 'docs'), path.join(website, 'versioned_docs', 'version-' + version), { recursive: true });
fs.writeFileSync(path.join(website, 'versioned_sidebars', 'version-' + version + '-sidebars.json'), '{}');
fs.writeFileSync(versionsPath, JSON.stringify([version, ...versions], null, 2) + '\\n');
process.stdout.write('Cut documentation version ' + version + '\\n');
`

interface Repo {
  root: string
  repo: string
  origin: string
}

const repos: Repo[] = []

afterEach(() => {
  while (repos.length > 0) {
    fs.rmSync(repos.pop()!.root, { recursive: true, force: true })
  }
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf-8' })

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/**
 * Repo with tags v0.6.0 (stable), v0.6.1 and v0.10.0 (prerelease candidates),
 * v0.9.0; HEAD is a later commit whose docs/ match no tag. Origin is a bare clone.
 */
function makeRepo(tags: string[] = ['0.6.0', '0.6.1', '0.9.0', '0.10.0'], stable = '0.6.0'): Repo {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routerly-docs-prerelease-test-'))
  const repo = path.join(root, 'repo')
  const origin = path.join(root, 'origin.git')
  repos.push({ root, repo, origin })

  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  write(path.join(repo, 'scripts', 'docs-prerelease.mjs'), fs.readFileSync(REAL_SCRIPT, 'utf-8'))
  write(path.join(repo, 'scripts', 'docs-version.mjs'), DOCS_VERSION_STUB)
  write(path.join(repo, 'website', 'sidebars.ts'), 'export default {}\n')
  write(path.join(repo, 'website', 'versioned_docs', 'version-' + stable, 'intro.md'), 'stable\n')
  write(path.join(repo, 'website', 'versioned_sidebars', 'version-' + stable + '-sidebars.json'), '{}')
  write(path.join(repo, 'website', 'versions.json'), JSON.stringify([stable], null, 2) + '\n')

  for (const v of tags) {
    write(path.join(repo, 'docs', 'intro.md'), `docs of ${v}\n`)
    write(path.join(repo, 'docs', 'assets', 'a.txt'), `${v}\n`)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', `release ${v}`)
    git(repo, 'tag', `v${v}`)
  }
  write(path.join(repo, 'docs', 'intro.md'), 'docs of HEAD (next)\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'next')

  git(root, 'clone', '-q', '--bare', repo, origin)
  git(repo, 'remote', 'add', 'origin', origin)
  return { root, repo, origin }
}

function runScript(r: Repo, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [path.join(r.repo, 'scripts', 'docs-prerelease.mjs')], {
    cwd: r.repo,
    encoding: 'utf-8',
    env: { ...GIT_ENV, ...env },
  })
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8'))

describe('ROUT-977 — unstable release docs (scripts/docs-prerelease.mjs)', () => {
  it('cuts the newest tag above the stable one, after it, and labels it via prerelease.json', () => {
    const r = makeRepo(['0.6.0', '0.6.1'])
    const result = runScript(r)

    expect(result.status, result.stderr).toBe(0)
    const versions = readJson(path.join(r.repo, 'website', 'versions.json'))
    expect(versions).toEqual(['0.6.0', '0.6.1'])
    expect(readJson(path.join(r.repo, 'website', 'prerelease.json'))).toEqual({
      version: '0.6.1',
      tag: 'v0.6.1',
    })
    // The snapshot is the tag's docs, assets included, not the worktree's.
    const cut = path.join(r.repo, 'website', 'versioned_docs', 'version-0.6.1')
    expect(fs.readFileSync(path.join(cut, 'intro.md'), 'utf-8')).toBe('docs of 0.6.1\n')
    expect(fs.readFileSync(path.join(cut, 'assets', 'a.txt'), 'utf-8')).toBe('0.6.1\n')
    // The worktree's docs come back as they were.
    expect(fs.readFileSync(path.join(r.repo, 'docs', 'intro.md'), 'utf-8')).toBe(
      'docs of HEAD (next)\n',
    )
  })

  it('compares versions as numbers: 0.10.0 beats 0.9.0', () => {
    const r = makeRepo(['0.6.0', '0.9.0', '0.10.0'])
    const result = runScript(r)

    expect(result.status, result.stderr).toBe(0)
    expect(readJson(path.join(r.repo, 'website', 'prerelease.json')).version).toBe('0.10.0')
    expect(readJson(path.join(r.repo, 'website', 'versions.json'))).toEqual(['0.6.0', '0.10.0'])
  })

  it('does nothing when the newest tag is the stable cut', () => {
    const r = makeRepo(['0.6.0'])
    const versionsBefore = fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')

    const result = runScript(r)

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('no unstable version added')
    expect(fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')).toBe(versionsBefore)
    expect(fs.existsSync(path.join(r.repo, 'website', 'prerelease.json'))).toBe(false)
    expect(fs.existsSync(path.join(r.repo, 'website', 'versioned_docs', 'version-0.6.1'))).toBe(false)
  })

  it('removes a stale prerelease.json when nothing is ahead of the stable cut', () => {
    const r = makeRepo(['0.6.0'])
    write(path.join(r.repo, 'website', 'prerelease.json'), '{"version":"0.5.0","tag":"v0.5.0"}\n')

    const result = runScript(r)

    expect(result.status, result.stderr).toBe(0)
    expect(fs.existsSync(path.join(r.repo, 'website', 'prerelease.json'))).toBe(false)
  })

  it('a failed cut leaves docs, sidebars, versions and versioned folders as they were', () => {
    const r = makeRepo(['0.6.0', '0.6.1'])
    const docsBefore = fs.readFileSync(path.join(r.repo, 'docs', 'intro.md'), 'utf-8')
    const versionsBefore = fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')

    const result = runScript(r, { STUB_CUT_FAIL: '1' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Documentation cut of 0.6.1 failed.')
    expect(fs.readFileSync(path.join(r.repo, 'docs', 'intro.md'), 'utf-8')).toBe(docsBefore)
    expect(fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')).toBe(versionsBefore)
    expect(fs.existsSync(path.join(r.repo, 'website', 'versioned_docs', 'version-0.6.1'))).toBe(false)
    expect(fs.existsSync(path.join(r.repo, 'website', 'versioned_sidebars', 'version-0.6.1-sidebars.json'))).toBe(false)
    expect(fs.existsSync(path.join(r.repo, 'website', 'prerelease.json'))).toBe(false)
  })

  it('fails without touching the site when origin cannot list tags', () => {
    const r = makeRepo(['0.6.0', '0.6.1'])
    fs.rmSync(r.origin, { recursive: true, force: true })
    const versionsBefore = fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')

    const result = runScript(r)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('git ls-remote origin failed')
    expect(fs.readFileSync(path.join(r.repo, 'website', 'versions.json'), 'utf-8')).toBe(versionsBefore)
    expect(fs.existsSync(path.join(r.repo, 'website', 'prerelease.json'))).toBe(false)
  })
})

describe('ROUT-977 — docs-deploy and CI order (contract)', () => {
  const deploy = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'docs-deploy.yml'), 'utf-8')
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8')
  const release = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf-8')

  it('restores this ref snapshots after the docs-versions layer, before the prerelease step and the build', () => {
    const layerReset = deploy.indexOf('git reset')
    const restore = deploy.indexOf('git checkout HEAD -- website/versioned_docs website/versioned_sidebars')
    const prerelease = deploy.indexOf('node scripts/docs-prerelease.mjs')
    const build = deploy.indexOf('npm run build --prefix website')

    expect(layerReset).toBeGreaterThan(-1)
    expect(restore).toBeGreaterThan(layerReset)
    expect(prerelease).toBeGreaterThan(restore)
    expect(build).toBeGreaterThan(prerelease)
  })

  it('CI builds the documentation site, so a broken page stops the release before the tag', () => {
    expect(ci).toContain('run: npm run build --prefix website')
  })

  it('release.yml does not cut or publish unstable docs (the release pipeline is unchanged)', () => {
    expect(release).not.toContain('docs-prerelease')
    expect(release).not.toContain('prerelease.json')
  })
})
