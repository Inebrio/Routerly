import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallConfig, Profile, RouterConfig } from '@routerly/shared';

let home: string;
const cc = (extra: Partial<CallConfig>): CallConfig => ({ enabled: true, tiers: { low: { effort: 'low' } }, ...extra });
const router = (id: string, callConfig?: CallConfig): RouterConfig => ({ id, name: id, ...(callConfig ? { callConfig } : {}) } as unknown as RouterConfig);
const profile = (id: string, callConfig?: CallConfig): Profile => ({ id, kind: 'routing', ...(callConfig ? { callConfig } : {}) } as unknown as Profile);
const TOKENS = [{ type: 'tokens', enabled: true }];

async function load() {
  const loader = await import('./loader.js');
  const mig = await import('./migrate-call-config-policies.js');
  const once = await import('./run-once.js');
  return { ...loader, ...mig, ...once };
}
const backups = async () => (await readdir(join(home, 'config'))).filter((f) => f.includes('bak-pre-call-config-policies'));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-ccp-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); delete process.env['ROUTERLY_HOME']; });

describe('migrateCallConfigPolicies (ROUT-306)', () => {
  it('ON without policies gets tokens on (router and profile); backups made', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('r', cc({}))]);
    await m.writeConfig('profiles', [profile('p', cc({}))]);
    expect(await m.migrateCallConfigPolicies()).toBe(2);
    expect((await m.readConfig('routers'))[0]!.callConfig!.policies).toEqual(TOKENS);
    expect(((await m.readConfig('profiles'))[0] as unknown as RouterConfig).callConfig!.policies).toEqual(TOKENS);
    expect((await backups()).length).toBe(2);
  });

  it('OFF config (like "UAT Router": tiers, no policies), explicit policies (even []) and no config stay untouched; no backup', async () => {
    const m = await load();
    const off = cc({ enabled: false, tiers: { low: { effort: 'low' }, high: { effort: 'high' } } });
    const rs = [router('off', off), router('none', cc({ policies: [] })), router('own', cc({ policies: [{ type: 'llm', enabled: true }] })), router('plain')];
    await m.writeConfig('routers', rs);
    expect(await m.migrateCallConfigPolicies()).toBe(0);
    expect(await m.readConfig('routers')).toEqual(rs);
    expect(await backups()).toEqual([]);
  });

  it('runOnce: does not run twice (a policy the operator turned off later stays off); a failure is not recorded', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('r', cc({}))]);
    expect(await m.runOnce('x', async () => { await m.migrateCallConfigPolicies(); })).toBe(true);
    const [r] = await m.readConfig('routers');
    await m.writeConfig('routers', [{ ...r!, callConfig: { ...r!.callConfig!, policies: [] } }]);
    expect(await m.runOnce('x', async () => { await m.migrateCallConfigPolicies(); })).toBe(false);
    expect((await m.readConfig('routers'))[0]!.callConfig!.policies).toEqual([]);
    await expect(m.runOnce('y', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await m.runOnce('y', async () => {})).toBe(true);
  });
});
