import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, chmod, symlink, lstat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { recoverLocalLogin } from './local-login.js';

// Lets one test make the final rename fail, as a full disk or a refused write would.
const fault = vi.hoisted(() => ({ rename: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (fault.rename) throw new Error('ENOSPC: no space left on device');
      return real.rename(from, to);
    },
  };
});

describe('recoverLocalLogin (emergency, no API)', () => {
  afterEach(() => { fault.rename = false; });

  async function rawHome(content: string) {
    const h = await mkdtemp(join(tmpdir(), 'rtr-ll-'));
    await mkdir(join(h, 'config'));
    await writeFile(join(h, 'config', 'settings.json'), content, { mode: 0o600 });
    return h;
  }
  const home = (settings: object) => rawHome(JSON.stringify(settings));
  const settingsOf = (h: string) => join(h, 'config', 'settings.json');
  /** Content as before and no backup, temporary file or lock of ours left behind. */
  async function expectUntouched(h: string, content: string) {
    expect(await readFile(settingsOf(h), 'utf-8')).toBe(content);
    expect(await readdir(join(h, 'config'))).toEqual(['settings.json']);
  }

  it('turns the password login on, keeps every other setting, backs the file up and leaves the mark for the audit log', async () => {
    const h = await home({ port: 3000, localLogin: 'disabled', requireMfa: true });
    const r = await recoverLocalLogin(h);
    expect(r.was).toBe('disabled');
    const after = JSON.parse(await readFile(settingsOf(h), 'utf-8'));
    expect(after).toMatchObject({ port: 3000, requireMfa: true, localLogin: 'enabled' });
    expect(Date.parse(after.localLoginRecoveredAt)).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(r.backup!, 'utf-8')).localLogin).toBe('disabled');
    expect((await stat(settingsOf(h))).mode & 0o777).toBe(0o600);
    expect((await stat(r.backup!)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(h, 'config'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('waits for the lock of a running service and keeps what it saved', async () => {
    const h = await home({ localLogin: 'disabled' });
    const file = settingsOf(h);
    const release = await lockfile.lock(file);
    const recovery = recoverLocalLogin(h);
    await new Promise((r) => setTimeout(r, 200));
    await writeFile(file, JSON.stringify({ localLogin: 'disabled', port: 4111 }));
    await release();
    await recovery;
    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject({ port: 4111, localLogin: 'enabled' });
  });

  it.each(['', ' \n\t\n'])('leaves an empty file (%j) alone: the default already has the password login on', async (content) => {
    const h = await rawHome(content);
    const r = await recoverLocalLogin(h);
    expect(r).toEqual({ file: settingsOf(h), was: 'enabled', backup: undefined });
    await expectUntouched(h, content);
  });

  it('refuses a file that is not JSON without quoting its content', async () => {
    const content = 'sk-very-secret {';
    const h = await rawHome(content);
    const error = await recoverLocalLogin(h).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(`Cannot change ${settingsOf(h)} (it is not valid JSON). Nothing was changed.`);
    await expectUntouched(h, content);
  });

  it.each(['null', '[]', '42', '"text"'])('refuses a file that holds %s instead of an object', async (content) => {
    const h = await rawHome(content);
    await expect(recoverLocalLogin(h)).rejects.toThrow(/not a JSON object.*Nothing was changed/);
    await expectUntouched(h, content);
  });

  it('a missing file says where to run it', async () => {
    const h = await mkdtemp(join(tmpdir(), 'rtr-ll-'));
    await expect(recoverLocalLogin(h)).rejects.toThrow(/service machine|ROUTERLY_HOME/);
  });

  it.skipIf(process.getuid?.() === 0)('a folder that cannot be written is said and nothing changes', async () => {
    const h = await home({ localLogin: 'disabled' });
    await chmod(join(h, 'config'), 0o500);
    try {
      await expect(recoverLocalLogin(h)).rejects.toThrow(/Cannot change .*EACCES.*Nothing was changed/);
      await expectUntouched(h, '{"localLogin":"disabled"}');
    } finally {
      await chmod(join(h, 'config'), 0o700);
    }
  });

  it('gives up when the lock stays taken, and changes nothing', async () => {
    const h = await home({ localLogin: 'disabled' });
    const release = await lockfile.lock(settingsOf(h));
    try {
      await expect(recoverLocalLogin(h)).rejects.toThrow(/Cannot change .*already being held.*Nothing was changed/);
    } finally {
      await release();
    }
    await expectUntouched(h, '{"localLogin":"disabled"}');
  }, 40_000);

  it('takes over a lock left by a killed process', async () => {
    const h = await home({ localLogin: 'disabled' });
    const lock = `${settingsOf(h)}.lock`;
    await mkdir(lock);
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await expect(recoverLocalLogin(h)).resolves.toMatchObject({ was: 'disabled' });
    expect(JSON.parse(await readFile(settingsOf(h), 'utf-8')).localLogin).toBe('enabled');
  });

  it('keeps a symbolic link and writes the file it points to', async () => {
    const h = await mkdtemp(join(tmpdir(), 'rtr-ll-'));
    await mkdir(join(h, 'config'));
    const target = join(h, 'real-settings.json');
    await writeFile(target, JSON.stringify({ localLogin: 'disabled' }), { mode: 0o600 });
    await symlink(target, settingsOf(h));
    const r = await recoverLocalLogin(h);
    expect((await lstat(settingsOf(h))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, 'utf-8')).localLogin).toBe('enabled');
    expect(JSON.parse(await readFile(r.backup!, 'utf-8')).localLogin).toBe('disabled');
  });

  it('a write that fails leaves no temporary file and no backup', async () => {
    const h = await home({ localLogin: 'disabled' });
    fault.rename = true;
    await expect(recoverLocalLogin(h)).rejects.toThrow(/ENOSPC.*Nothing was changed/);
    await expectUntouched(h, '{"localLogin":"disabled"}');
  });
});
