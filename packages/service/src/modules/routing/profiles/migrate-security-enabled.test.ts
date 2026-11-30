import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RouterConfig, SecurityProfile } from '@routerly/shared';

let home: string;
const enabledRule = { type: 'regex', target: 'request', block: true, config: { patterns: ['secret'] } };
const disabledRule = { ...enabledRule, enabled: false };
const router = (id: string, extra: Partial<RouterConfig> = {}): RouterConfig =>
  ({ id, name: id, ...extra }) as unknown as RouterConfig;
const securityOverlay = {
  id: 'sec-1',
  kind: 'security',
  version: 1,
  label: 'My security',
  builtin: false,
  guardrails: { rules: [enabledRule] },
  pii: { policies: [] },
} as unknown as SecurityProfile;

async function load() {
  const loader = await import('../../config/loader.js');
  const mig = await import('./migrate-security-enabled.js');
  return { ...loader, ...mig };
}
const backups = async () => (await readdir(join(home, 'config'))).filter(f => f.includes('bak-pre-security-enabled'));

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rly-sec-en-'));
  process.env['ROUTERLY_HOME'] = home;
  await mkdir(join(home, 'config'), { recursive: true });
  vi.resetModules();
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  delete process.env['ROUTERLY_HOME'];
});

describe('migrateSecurityEnabled (ROUT-924)', () => {
  it('a router with a bound security profile gets the switch on', async () => {
    const m = await load();
    await m.writeConfig('profiles', [securityOverlay as never]);
    await m.writeConfig('routers', [router('a', { securityProfileId: 'sec-1' })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(1);
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBe(true);
    expect((await backups()).length).toBe(1);
  });

  it('a router with an enabled inline rule gets the switch on; its rules are kept', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { guardrails: { rules: [enabledRule] } as never })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(1);
    const [r] = await m.readConfig('routers');
    expect(r!.securityEnabled).toBe(true);
    expect(r!.guardrails).toEqual({ rules: [enabledRule] });
  });

  it('injection detection alone counts as an active inline config', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { guardrails: { detectInjection: true, rules: [] } as never })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(1);
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBe(true);
  });

  it('only disabled rules and PII policies: no effect today, the field is not written', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', {
      guardrails: { rules: [disabledRule] } as never,
      pii: { policies: [{ enabled: false, target: 'request', entities: ['EMAIL'] }] } as never,
    })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(0);
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBeUndefined();
    expect((await backups()).length).toBe(0);
  });

  it('security profile null runs nothing: not switched on, the inline config is reported instead', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { securityProfileId: null, pii: { policies: [{ target: 'output', entities: ['EMAIL'] }] } as never })]);
    const result = await m.migrateSecurityEnabled();
    expect(result).toEqual({ changed: 0, inlineOnly: ['a'] });
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBeUndefined();
  });

  it('an unresolved profile id counts only when inline config is active today', async () => {
    const m = await load();
    await m.writeConfig('routers', [
      router('ghost-only', { securityProfileId: 'ghost' }),
      router('ghost-inline', { securityProfileId: 'ghost', guardrails: { rules: [enabledRule] } as never }),
    ]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(1);
    const [only, inline] = await m.readConfig('routers');
    expect(only!.securityEnabled).toBeUndefined();
    expect(inline!.securityEnabled).toBe(true);
  });

  it('a router with no security config at all keeps no field', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a')]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(0);
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBeUndefined();
  });

  it('never overwrites a value already present, including an explicit false', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { securityEnabled: false, guardrails: { rules: [enabledRule] } as never })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(0);
    expect((await m.readConfig('routers'))[0]!.securityEnabled).toBe(false);
    expect((await backups()).length).toBe(0);
  });

  it('a second run changes nothing', async () => {
    const m = await load();
    await m.writeConfig('routers', [router('a', { guardrails: { rules: [enabledRule] } as never })]);
    expect((await m.migrateSecurityEnabled()).changed).toBe(1);
    expect((await m.migrateSecurityEnabled()).changed).toBe(0);
  });

  it('no routers file: nothing to do and no backup', async () => {
    const m = await load();
    expect(await m.migrateSecurityEnabled()).toEqual({ changed: 0, inlineOnly: [] });
    expect((await backups()).length).toBe(0);
  });
});
