#!/usr/bin/env node
// In a git worktree, node_modules is a symlink to the main checkout's install, so
// `@routerly/*` resolves to the main checkout's packages (possibly another branch).
// Replace that symlink with a real directory: every entry links to the shared install,
// except `@routerly`, which links to this worktree's own packages. Idempotent; no-op elsewhere.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(root, 'node_modules');

// The install belongs to another git worktree (.git is a file there) when the dir holding it is one.
const isOtherWorktree = (installDir) => fs.statSync(path.join(installDir, '..', '.git'), { throwIfNoEntry: false })?.isFile() ?? false;
// Hardlink clone (same filesystem: ~no space, seconds); plain copy on EXDEV. Independent of the source's removal.
const cloneInstall = (src, dst) => {
  try { execFileSync('cp', ['-a', '-l', src, dst], { stdio: 'pipe' }); }
  catch { fs.rmSync(dst, { recursive: true, force: true }); execFileSync('cp', ['-a', src, dst]); }
};

// website/ is not an npm workspace: share the main checkout's install (docs-version tests need it).
const wnm = path.join(root, 'website', 'node_modules');
if (!fs.existsSync(wnm) && fs.existsSync(path.join(root, 'node_modules'))) {
  const inst = fs.realpathSync(path.join(root, 'node_modules'));
  const mainWnm = path.join(inst, '..', 'website', 'node_modules');
  if (fs.existsSync(mainWnm)) {
    if (isOtherWorktree(inst)) cloneInstall(mainWnm, wnm);
    else fs.symlinkSync(mainWnm, wnm);
  }
}

if (fs.lstatSync(nm, { throwIfNoEntry: false })?.isSymbolicLink()) {
  const target = fs.realpathSync(nm);
  fs.unlinkSync(nm);
  if (isOtherWorktree(target)) {
    // chain worktree -> worktree would dangle when the other is removed: own copy instead
    cloneInstall(target, nm);
    fs.rmSync(path.join(nm, '@routerly'), { recursive: true, force: true });
  } else {
    fs.mkdirSync(nm);
    for (const entry of fs.readdirSync(target)) {
      if (entry !== '@routerly') fs.symlinkSync(path.join(target, entry), path.join(nm, entry));
    }
  }
  fs.mkdirSync(path.join(nm, '@routerly'));
  for (const pkg of fs.readdirSync(path.join(root, 'packages'))) {
    fs.symlinkSync(path.join('..', '..', 'packages', pkg), path.join(nm, '@routerly', pkg));
  }
  console.log(`node_modules: @routerly/* now resolves to ${root}/packages`);
}
