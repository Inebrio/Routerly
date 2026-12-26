import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { recoverLocalLogin } from './local-login.js';

describe('recoverLocalLogin (emergency, no API)', () => {
  async function home(settings: object) {
    const h = await mkdtemp(join(tmpdir(), 'rtr-ll-'));
    await mkdir(join(h, 'config'));
    await writeFile(join(h, 'config', 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
    return h;
  }
  it('turns the password login on, keeps every other setting, backs the file up and leaves the mark for the audit log', async () => {
    const h = await home({ port: 3000, localLogin: 'disabled', requireMfa: true });
    const r = await recoverLocalLogin(h);
    expect(r.was).toBe('disabled');
    const after = JSON.parse(await readFile(join(h, 'config', 'settings.json'), 'utf-8'));
    expect(after).toMatchObject({ port: 3000, requireMfa: true, localLogin: 'enabled' });
    expect(Date.parse(after.localLoginRecoveredAt)).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(r.backup, 'utf-8')).localLogin).toBe('disabled');
    expect((await stat(join(h, 'config', 'settings.json'))).mode & 0o777).toBe(0o600);
    expect((await readdir(join(h, 'config'))).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
  // RLY-629: the service may be saving at the same moment.
  it('waits for the settings lock and keeps what the holder saved', async () => {
    const h = await home({ port: 3000, localLogin: 'disabled' });
    const file = join(h, 'config', 'settings.json');
    const release = await lockfile.lock(file);
    const done = recoverLocalLogin(h);
    await new Promise((r) => setTimeout(r, 200));
    await writeFile(file, JSON.stringify({ port: 3000, localLogin: 'disabled', defaultLanguage: 'it' }));
    await release();
    await done;
    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject({ defaultLanguage: 'it', localLogin: 'enabled' });
  });
  it('a missing file says where to run it', async () => {
    const h = await mkdtemp(join(tmpdir(), 'rtr-ll-'));
    await expect(recoverLocalLogin(h)).rejects.toThrow(/service machine|ROUTERLY_HOME/);
  });
});
