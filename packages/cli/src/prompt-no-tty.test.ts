import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./index.ts', import.meta.url));

// Runs the real CLI with stdin closed (like `cmd </dev/null` in a script or pipeline).
function runWithoutTty(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'routerly-no-tty-'));
  return spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: 100_000, // cold tsx start on a loaded box; under the 120s testTimeout
  });
}

describe('interactive prompts without a TTY', () => {
  it('auth login without --password exits 1 with a clean message, no stack trace', () => {
    const r = runWithoutTty(['auth', 'login', '--url', 'http://127.0.0.1:1', '--email', 'you@example.com']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('input closed before the prompt was answered');
    expect(r.stderr).not.toContain('ExitPromptError');
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('update run without --yes exits 1 asking for --yes', () => {
    const r = runWithoutTty(['update', 'run']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Pass --yes');
  });
});

it('every Inquirer prompt goes through ask() in prompt.ts', () => {
  const src = fileURLToPath(new URL('.', import.meta.url));
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'prompt.ts')
    .filter(f => /from 'inquirer'|import\('inquirer'\)/.test(readFileSync(join(src, f), 'utf8')));
  expect(offenders).toEqual([]);
});
