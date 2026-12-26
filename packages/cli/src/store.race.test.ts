import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STORE = new URL('./store.ts', import.meta.url).href;
const PROCESSES = 8;
const SAVES = 3;

// One separate CLI process: waits for the others, then logs in SAVES accounts, one after the other.
const CHILD = `
const { existsSync, writeFileSync } = await import('node:fs');
const { saveAccount } = await import(process.env.STORE);
writeFileSync(process.env.READY, '');
while (!existsSync(process.env.GO)) await new Promise((r) => setTimeout(r, 2));
for (let i = 0; i < ${SAVES}; i++) {
  const email = 'u' + process.env.ID + '-' + i + '@example.com';
  await saveAccount({ alias: process.env.ALIAS || email.split('@')[0], serverUrl: 'http://localhost:3000', email, token: 't', expiresAt: 1 }, { keepExisting: true });
}
`;

/** Runs PROCESSES parallel processes on one account file and returns what is left in it. */
async function race(env: { ALIAS?: string } = {}, seed?: object) {
  const home = mkdtempSync(join(tmpdir(), 'routerly-race-'));
  const file = join(home, 'cli', 'config.json');
  if (seed) {
    mkdirSync(join(home, 'cli'), { recursive: true });
    writeFileSync(file, JSON.stringify(seed));
  }
  const go = join(home, 'go');
  const exits = Array.from({ length: PROCESSES }, (_, id) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CHILD], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, ...env, ROUTERLY_HOME: home, STORE, GO: go, READY: join(home, `ready-${id}`), ID: String(id) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    return new Promise<{ code: number | null; stderr: string }>((resolve) => child.on('close', (code) => resolve({ code, stderr })));
  });
  const ready = () => Array.from({ length: PROCESSES }, (_, id) => existsSync(join(home, `ready-${id}`))).every(Boolean);
  for (const end = Date.now() + 90_000; !ready() && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  writeFileSync(go, '');
  for (const r of await Promise.all(exits)) expect(r).toEqual({ code: 0, stderr: '' });
  return JSON.parse(readFileSync(file, 'utf-8')) as { accounts: { alias: string; email: string }[]; currentAlias: string };
}

const everyEmail = () => Array.from({ length: PROCESSES }, (_, p) => Array.from({ length: SAVES }, (_, i) => `u${p}-${i}@example.com`)).flat().sort();

describe('parallel CLI processes on the account file', () => {
  it('keep every account, starting from an empty list', async () => {
    const cfg = await race();
    expect(cfg.accounts.map((a) => a.email).sort()).toEqual(everyEmail());
  });

  it('keep every account next to the one already saved, which stays current', async () => {
    const first = { alias: 'default', serverUrl: 'http://localhost:3000', email: 'first@example.com', token: 't', expiresAt: 1 };
    const cfg = await race({}, { accounts: [first], currentAlias: 'default' });
    expect(cfg.accounts.map((a) => a.email).sort()).toEqual(['first@example.com', ...everyEmail()].sort());
    expect(cfg.currentAlias).toBe('default');
  });

  it('that all ask for the same alias get numbered ones instead of replacing each other', async () => {
    const cfg = await race({ ALIAS: 'default' });
    expect(cfg.accounts.map((a) => a.email).sort()).toEqual(everyEmail());
    expect(new Set(cfg.accounts.map((a) => a.alias)).size).toBe(PROCESSES * SAVES);
  });
});
