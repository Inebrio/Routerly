import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, writeFile, readFile, readdir, stat, chown, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite } from './safe-file.js';

// A test run cannot create a file of another user: `otherOwner` reports one for that path, and chown is refused
// as it is to who is neither that user nor root.
const fault = vi.hoisted(() => ({ otherOwner: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    stat: async (path: string) => {
      const stats = await real.stat(path);
      if (path === fault.otherOwner) stats.uid += 1;
      return stats;
    },
    chown: async (path: string, uid: number, gid: number) => {
      if (fault.otherOwner) throw new Error('EPERM: operation not permitted, chown');
      return real.chown(path, uid, gid);
    },
  };
});

// 65534 stands for a group not mapped in a container or sandbox: chown to it is refused.
const secondaryGroup = process.getgroups?.().find((g) => g !== process.getgid?.() && g !== 65534);

describe('atomicWrite keeps the file whose it was', () => {
  afterEach(() => { fault.otherOwner = ''; });
  const folder = () => mkdtemp(join(tmpdir(), 'rtr-aw-'));

  it('writes through a symbolic link and leaves it a link', async () => {
    const dir = await folder();
    await writeFile(join(dir, 'target'), 'old', { mode: 0o600 });
    await symlink(join(dir, 'target'), join(dir, 'link'));
    await atomicWrite(join(dir, 'link'), 'new');
    expect((await lstat(join(dir, 'link'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(dir, 'target'), 'utf-8')).toBe('new');
  });

  it.skipIf(secondaryGroup === undefined)('keeps the group of the replaced file', async () => {
    const file = join(await folder(), 'file');
    await writeFile(file, 'old');
    await chown(file, process.getuid!(), secondaryGroup!);
    await atomicWrite(file, 'new');
    expect((await stat(file)).gid).toBe(secondaryGroup);
  });

  it('fails, changing nothing, when the owner cannot be kept', async () => {
    const dir = await folder();
    const file = join(dir, 'file');
    await writeFile(file, 'old');
    fault.otherOwner = file;
    await expect(atomicWrite(file, 'new')).rejects.toThrow(/owner of the file or as root.*EPERM/);
    expect(await readFile(file, 'utf-8')).toBe('old');
    expect(await readdir(dir)).toEqual(['file']);
  });
});
