import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyFixedEffort, appliedCallConfigText, callConfigTraceLines, effortReasonText, parseFixedEffort, printCallConfig, readCallConfigArg } from './call-config.js';
import type { CallConfig } from '@routerly/shared';

afterEach(() => vi.restoreAllMocks());

describe('call configuration CLI helpers', () => {
  it('reads inline JSON and reports invalid JSON', () => {
    expect(readCallConfigArg('{"enabled":true}')).toEqual({ enabled: true });
    expect(() => readCallConfigArg('{invalid')).toThrow('Invalid call configuration JSON:');
  });

  it('reads configuration from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routerly-call-config-'));
    try {
      const path = join(dir, 'config.json');
      writeFileSync(path, '{"enabled":false}');
      expect(readCallConfigArg('@' + path)).toEqual({ enabled: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('describes a missing configuration', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig(undefined);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(not configured)'));
  });

  it('prints defaults for disabled configuration with empty settings', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig({ enabled: false, tiers: {} } as never);
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('no');
    expect(output).toContain('(keep all)');
    expect(output).toContain('(no settings)');
  });

  it('prints configured thresholds, client values and tier settings', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig({
      enabled: true,
      thresholds: { mediumFromTokens: 123, highFromTokens: 456 },
      clientValues: { effort: 'high' },
      tiers: {
        low: { effort: 'low', maxOutputTokens: 42, verbosity: 'high' },
        medium: { maxOutputTokens: 0 },
        high: { verbosity: 'low' },
      },
    } as never, '>>');
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('>>');
    expect(output).toContain('medium from 123 tokens, high from 456 tokens');
    expect(output).toContain('effort=high');
    expect(output).toContain('max-output-tokens=42');
    expect(output).toContain('verbosity=high');
  });
});

describe('fixed effort per task (ROUT-1253)', () => {
  const cfg = (extra: Partial<CallConfig> = {}): CallConfig => ({ enabled: true, tiers: {}, ...extra });
  const NOTE = 'No tier sets an effort: the option applies once one does.';

  it('parseFixedEffort accepts only on and off', () => {
    expect(parseFixedEffort('on')).toBe(true);
    expect(parseFixedEffort('off')).toBe(false);
    expect(() => parseFixedEffort('yes')).toThrow('--fixed-effort must be on or off');
  });

  it('first enable without a managed effort: true, the value and the note', () => {
    const cc = cfg();
    expect(applyFixedEffort(cc, { flag: undefined, hadSaved: false, fromJson: false })).toEqual(['Fixed effort per task: on (set on first enable; turn off with --fixed-effort off)', NOTE]);
    expect(cc.fixedEffortPerTask).toBe(true);
  });

  it('first enable with an effort in a column, or clientValues.effort override: no note', () => {
    expect(applyFixedEffort(cfg({ tiers: { high: { effort: 'high' } } }), { flag: undefined, hadSaved: false, fromJson: false })).toHaveLength(1);
    expect(applyFixedEffort(cfg({ clientValues: { effort: 'override' } }), { flag: undefined, hadSaved: false, fromJson: false })).toHaveLength(1);
  });

  it('the flag wins over the JSON and the first enable; off is saved as false', () => {
    const cc = cfg({ fixedEffortPerTask: true });
    expect(applyFixedEffort(cc, { flag: false, hadSaved: false, fromJson: true })).toEqual(['Fixed effort per task: off']);
    expect(cc.fixedEffortPerTask).toBe(false);
  });

  it('nothing changes for a saved config without the field, a JSON naming it, or a config left off', () => {
    for (const [cc, o] of [[cfg(), { hadSaved: true, fromJson: false }], [cfg({ fixedEffortPerTask: false }), { hadSaved: false, fromJson: true }], [cfg({ enabled: false }), { hadSaved: false, fromJson: false }]] as const) {
      const before = structuredClone(cc);
      expect(applyFixedEffort(cc, { flag: undefined, ...o })).toEqual([]);
      expect(cc).toEqual(before);
    }
  });

  it('a flag on a config that is off says it does not apply yet', () => {
    expect(applyFixedEffort(cfg({ enabled: false, tiers: { low: { effort: 'low' } } }), { flag: true, hadSaved: true, fromJson: false }))
      .toEqual(['Fixed effort per task: on', 'Saved; the call configuration is off, so it does not apply yet.']);
  });
});

describe('fixed effort reason (ROUT-1251)', () => {
  it('words every reason and never prints an unknown code', () => {
    expect(['first_round', 'remembered', 'changed', 'not_remembered', 'bogus'].map(effortReasonText)).toEqual([
      'set by the first step of the task', 'kept from the task', 'decided again: configuration changed', 'not remembered, decided normally', 'reason not recognized',
    ]);
  });

  it('the applied cell and the trace lines carry the reason only when the call recorded one', () => {
    const applied = { tier: 'low', source: 'router', applied: { effort: 'low' } } as const;
    expect(appliedCallConfigText({ ...applied, effortReason: 'remembered' })).toBe('low: effort=low; effort kept from the task');
    expect(appliedCallConfigText(applied)).toBe('low: effort=low');
    expect(callConfigTraceLines({ tier: 'low', source: 'router', desired: { effort: 'low' }, effortReason: 'first_round' })).toContain('Fixed effort: set by the first step of the task');
    expect(callConfigTraceLines({ tier: 'low', source: 'router', desired: { effort: 'low' } }).join('\n')).not.toContain('Fixed effort');
  });
});
