import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('backupConfigFile', () => {
  it('copies the file next to itself; returns undefined when it does not exist', async () => {
    const home = await mkdtemp(join(tmpdir(), 'rly-bak-'));
    process.env['ROUTERLY_HOME'] = home;
    await mkdir(join(home, 'config'), { recursive: true });
    const { backupConfigFile } = await import('./backup.js');
    expect(await backupConfigFile('users', 'test')).toBeUndefined();
    await writeFile(join(home, 'config', 'users.json'), '[{"id":"u1"}]');
    const dest = await backupConfigFile('users', 'test');
    expect(dest).toMatch(/users\.json\.bak-test-/);
    expect(await readFile(dest!, 'utf-8')).toBe('[{"id":"u1"}]');
    expect((await readdir(join(home, 'config'))).length).toBe(2);
  });
});
