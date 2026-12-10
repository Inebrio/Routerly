#!/usr/bin/env node
// ────────────────────────────────────────────────────────────────────────────
// Routerly — unstable documentation for the newest release tag
// Run by docs-deploy.yml before the site build, never by release.yml. Nothing
// is saved to docs-versions: the snapshot exists only in the build.
//
// If the highest vX.Y.Z tag on origin is newer than the last stable cut
// (first entry of website/versions.json), this script:
//   1. cuts the docs/ of that tag with scripts/docs-version.mjs (same code
//      path as a stable cut, assets included);
//   2. puts the cut second in website/versions.json, after the stable one, so
//      the stable version stays the default served at `/`;
//   3. writes website/prerelease.json, which docusaurus.config.ts reads to
//      label the cut "X.Y.Z (unstable)" with an unreleased banner.
// Otherwise it removes website/prerelease.json and changes nothing else.
//
// Exit 0: nothing to do, or the cut succeeded. Exit 1: the cut failed; the
// docs/, sidebars, versions.json and versioned folders are back as they were.
// ────────────────────────────────────────────────────────────────────────────

import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const WEBSITE_DIR = path.join(REPO_ROOT, 'website');
const VERSIONS_PATH = path.join(WEBSITE_DIR, 'versions.json');
const PRERELEASE_PATH = path.join(WEBSITE_DIR, 'prerelease.json');
const SIDEBARS_PATH = path.join(WEBSITE_DIR, 'sidebars.ts');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const DOCS_VERSION_SCRIPT = path.join(SCRIPT_DIR, 'docs-version.mjs');
const VERSIONED_DOCS_DIR = path.join(WEBSITE_DIR, 'versioned_docs');
const VERSIONED_SIDEBARS_DIR = path.join(WEBSITE_DIR, 'versioned_sidebars');

const die = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const compareSemver = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
};

// ─── 1. Read the last stable cut ───────────────────────────────────────────
let versions;
try {
  versions = JSON.parse(fs.readFileSync(VERSIONS_PATH, 'utf-8'));
} catch (err) {
  die(`Could not read ${VERSIONS_PATH}: ${err.message}`);
}
if (!Array.isArray(versions) || versions.length === 0) {
  // No stable cut yet: nothing to place an unstable version after.
  fs.rmSync(PRERELEASE_PATH, { force: true });
  process.stdout.write('No stable documentation version cut: no unstable version added.\n');
  process.exit(0);
}
const lastStable = versions[0];

// ─── 2. Find the newest release tag on origin ──────────────────────────────
const remote = spawnSync('git', ['ls-remote', '--tags', '--refs', 'origin', 'refs/tags/v*'], {
  cwd: REPO_ROOT,
  encoding: 'utf-8',
});
if (remote.status !== 0) {
  die(`git ls-remote origin failed (exit ${remote.status}): ${remote.stderr.trim()}`);
}

const tags = remote.stdout
  .split('\n')
  .map((line) => line.split('\t')[1]?.replace('refs/tags/v', ''))
  .filter((v) => v && SEMVER_RE.test(v));

const newest = tags.sort(compareSemver).at(-1);

if (!newest || compareSemver(newest, lastStable) <= 0) {
  fs.rmSync(PRERELEASE_PATH, { force: true });
  process.stdout.write(
    `No release tag newer than the stable ${lastStable}: no unstable version added.\n`,
  );
  process.exit(0);
}

const version = newest;
const tag = `v${version}`;
process.stdout.write(`Adding unstable documentation ${version} (tag ${tag}) after stable ${lastStable}\n`);

// ─── 3. Keep the current state so a failed cut leaves the site untouched ───
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routerly-docs-prerelease-'));
const backupDocs = path.join(backupDir, 'docs');
const backupSidebars = path.join(backupDir, 'sidebars.ts');
const backupVersions = path.join(backupDir, 'versions.json');
fs.cpSync(DOCS_DIR, backupDocs, { recursive: true });
fs.copyFileSync(SIDEBARS_PATH, backupSidebars);
fs.copyFileSync(VERSIONS_PATH, backupVersions);

const restoreWorktree = () => {
  fs.rmSync(DOCS_DIR, { recursive: true, force: true });
  fs.cpSync(backupDocs, DOCS_DIR, { recursive: true });
  fs.copyFileSync(backupSidebars, SIDEBARS_PATH);
};

const cleanupCut = () => {
  fs.rmSync(path.join(VERSIONED_DOCS_DIR, `version-${version}`), { recursive: true, force: true });
  fs.rmSync(path.join(VERSIONED_SIDEBARS_DIR, `version-${version}-sidebars.json`), { force: true });
  fs.copyFileSync(backupVersions, VERSIONS_PATH);
  fs.rmSync(PRERELEASE_PATH, { force: true });
};

const fail = (message) => {
  try {
    restoreWorktree();
    cleanupCut();
  } finally {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  die(message);
};

// ─── 4. Fetch the tag and put its docs/ and sidebars in the worktree ──────
try {
  execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/tags/${tag}:refs/tags/${tag}`], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
} catch (err) {
  fail(`Could not fetch tag ${tag} from origin: ${err.message}`);
}

try {
  fs.rmSync(DOCS_DIR, { recursive: true, force: true });
  const archive = execFileSync('git', ['archive', tag, '--', 'docs', 'website/sidebars.ts'], {
    cwd: REPO_ROOT,
    maxBuffer: 256 * 1024 * 1024,
  });
  const extracted = spawnSync('tar', ['-x', '-C', REPO_ROOT], { input: archive });
  if (extracted.status !== 0) {
    throw new Error(`tar failed: ${extracted.stderr.toString().trim()}`);
  }
} catch (err) {
  fail(`Could not extract docs of ${tag}: ${err.message}`);
}

// ─── 5. Cut the version with the stable code path ─────────────────────────
const cut = spawnSync(process.execPath, [DOCS_VERSION_SCRIPT, version], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
});
restoreWorktree();
if (cut.status !== 0) {
  fail(`Documentation cut of ${version} failed.`);
}

// ─── 6. Place it after the stable version; stable stays the default ───────
const cutVersions = JSON.parse(fs.readFileSync(VERSIONS_PATH, 'utf-8'));
const rest = cutVersions.filter((v) => v !== version && v !== lastStable);
fs.writeFileSync(VERSIONS_PATH, `${JSON.stringify([lastStable, version, ...rest], null, 2)}\n`);

fs.writeFileSync(PRERELEASE_PATH, `${JSON.stringify({ version, tag }, null, 2)}\n`);
fs.rmSync(backupDir, { recursive: true, force: true });

process.stdout.write(`Unstable documentation ${version} added. website/versions.json:\n`);
process.stdout.write(fs.readFileSync(VERSIONS_PATH, 'utf-8'));
process.exit(0);
