import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompactorPolicyStep, RouterConfig } from '@routerly/shared';

let home: string;
const router = (compactor: unknown): RouterConfig => ({ id: 'r', name: 'r', compactor } as unknown as RouterConfig);
const pol = (enabled: boolean): CompactorPolicyStep[] => [
  { id: 'clear-tool-results', enabled }, { id: 'condense', enabled }, { id: 'truncate-oldest', enabled }, { id: 'llm-summary', enabled },
];

async function load() {
  const loader = await import('./loader.js');
  const mig = await import('./migrate-compactor-classes.js');
  const once = await import('./run-once.js');
  return { ...loader, ...mig, ...once };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-cc-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  const { vi } = await import('vitest');
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migrateCompactorClasses', () => {
  it('field absent: lossy policies on are switched off, others stay; field dropped; backup made', async () => {
    const m = await load();
    await m.writeConfig('routers', [router({ enabled: true, mode: 'always', policies: pol(true) })]);
    expect(await m.migrateCompactorClasses()).toBe(1);
    const [r] = await m.readConfig('routers');
    expect(r!.compactor!.policies.map((p) => `${p.id}:${p.enabled}`)).toEqual(['clear-tool-results:true', 'condense:true', 'truncate-oldest:false', 'llm-summary:false']);
    expect(r!.compactor).not.toHaveProperty('allowedClasses');
    expect((await readdir(join(home, 'config'))).some((f) => f.includes('bak-pre-compactor-classes'))).toBe(true);
  });

  it('field with lossy allowed: everything stays on', async () => {
    const m = await load();
    await m.writeConfig('routers', [router({ enabled: true, mode: 'always', allowedClasses: ['lossless', 'recoverable', 'lossy'], policies: pol(true) })]);
    await m.migrateCompactorClasses();
    expect((await m.readConfig('routers'))[0]!.compactor!.policies.every((p) => p.enabled)).toBe(true);
  });

  it('empty field switches every policy off', async () => {
    const m = await load();
    await m.writeConfig('routers', [router({ enabled: true, mode: 'always', allowedClasses: [], policies: pol(true) })]);
    await m.migrateCompactorClasses();
    expect((await m.readConfig('routers'))[0]!.compactor!.policies.some((p) => p.enabled)).toBe(false);
  });

  it('no routers or no compactor: nothing written, no backup', async () => {
    const m = await load();
    expect(await m.migrateCompactorClasses()).toBe(0);
    await m.writeConfig('routers', [{ id: 'r', name: 'r' } as RouterConfig]);
    expect(await m.migrateCompactorClasses()).toBe(0);
    expect((await readdir(join(home, 'config'))).some((f) => f.includes('bak-'))).toBe(false);
  });

  it('runOnce: second run does not switch off a lossy policy the user turned on later; failure is not recorded', async () => {
    const m = await load();
    await m.writeConfig('routers', [router({ enabled: true, mode: 'always', policies: pol(true) })]);
    expect(await m.runOnce('x', async () => { await m.migrateCompactorClasses(); })).toBe(true);
    const [r] = await m.readConfig('routers');
    await m.writeConfig('routers', [{ ...r!, compactor: { ...r!.compactor!, policies: pol(true) } }]);
    expect(await m.runOnce('x', async () => { await m.migrateCompactorClasses(); })).toBe(false);
    expect((await m.readConfig('routers'))[0]!.compactor!.policies.every((p) => p.enabled)).toBe(true);
    await expect(m.runOnce('y', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await m.runOnce('y', async () => {})).toBe(true);
  });
});
