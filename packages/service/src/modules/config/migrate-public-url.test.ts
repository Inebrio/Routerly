import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Settings } from '@routerly/shared';

let home: string;

async function load() {
  const loader = await import('./loader.js');
  const mig = await import('./migrate-public-url.js');
  return { ...loader, ...mig };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-pu-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  const { vi } = await import('vitest');
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migratePublicUrlDefault (ROUT-1282)', () => {
  it('removes the old default only, keeps every other value, backs up settings.json', async () => {
    const m = await load();
    await m.writeConfig('settings', { port: 4000, publicUrl: 'http://localhost:3000', channel: 'beta' } as Settings);
    expect(await m.migratePublicUrlDefault()).toBe(true);
    expect(await m.readConfig('settings')).toEqual({ port: 4000, channel: 'beta' });
    expect((await readdir(join(home, 'config'))).some((f) => f.includes('pre-public-url-default'))).toBe(true);
  });

  it('is idempotent and leaves a chosen address alone', async () => {
    const m = await load();
    await m.writeConfig('settings', { port: 3000, publicUrl: 'https://gw.example.com' } as Settings);
    expect(await m.migratePublicUrlDefault()).toBe(false);
    expect(await m.migratePublicUrlDefault()).toBe(false);
    expect((await m.readConfig('settings')).publicUrl).toBe('https://gw.example.com');
  });

  it('a fresh install no longer gets a publicUrl by default', async () => {
    const m = await load();
    expect((await m.readConfig('settings')).publicUrl).toBeUndefined();
    expect(await m.migratePublicUrlDefault()).toBe(false);
  });
});
