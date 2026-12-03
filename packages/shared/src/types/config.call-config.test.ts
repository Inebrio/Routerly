import { requestedOutputTokens, callValueRanges, normalizeProposedValue, combineCallValues } from './config.js'
import { describe, it, expect } from 'vitest';
import { validateCallConfig, callSettingSupport } from './config.js';
import type { CallConfig, ModelConfig } from './config.js';

const cfg = (extra: Partial<CallConfig> = {}): CallConfig => ({ enabled: true, tiers: {}, policies: [{ type: 'tokens', enabled: true }], ...extra });

describe('validateCallConfig', () => {
  it('accepts undefined, empty and defaults', () => {
    expect(validateCallConfig(undefined)).toEqual([]);
    expect(validateCallConfig(cfg())).toEqual([]);
  });
  it('rejects out-of-range or fractional max output tokens with the tier path', () => {
    const issues = validateCallConfig(cfg({ tiers: { low: { maxOutputTokens: 15 }, high: { maxOutputTokens: 1.5 } } }));
    expect(issues.map(i => [i.code, i.path])).toEqual([
      ['invalid_max_output_tokens', 'tiers.low.maxOutputTokens'],
      ['invalid_max_output_tokens', 'tiers.high.maxOutputTokens'],
    ]);
  });
  it('rejects medium >= high, also against the defaults', () => {
    expect(validateCallConfig(cfg({ thresholds: { mediumFromTokens: 5000, highFromTokens: 5000 } })).map(i => i.code)).toEqual(['invalid_thresholds']);
    expect(validateCallConfig(cfg({ thresholds: { mediumFromTokens: 20000 } })).map(i => i.code)).toEqual(['invalid_thresholds']);
  });
});

describe('callSettingSupport', () => {
  const m = (caps?: ModelConfig['capabilities']) => ({ id: 'openai/gpt-5', provider: 'openai', ...(caps ? { capabilities: caps } : {}) }) as ModelConfig;
  it('reports the built-in default and its source when not declared', () => {
    expect(callSettingSupport('effort', m())).toEqual({ supported: true, source: 'default' });
  });
  it('declared value wins over the default in both directions', () => {
    expect(callSettingSupport('effort', m({ reasoningEffort: false }))).toEqual({ supported: false, source: 'declared' });
    const custom = { id: 'ollama/x', provider: 'ollama', capabilities: { verbosity: true } } as ModelConfig;
    expect(callSettingSupport('verbosity', custom)).toEqual({ supported: true, source: 'declared' });
  });
  it('gpt-6 and later get effort/verbosity from the shared family rule (ROUT-670)', () => {
    for (const id of ['openai/gpt-6-luna', 'openai/gpt-6.1-sol']) {
      const model = { id, provider: 'openai' } as ModelConfig;
      expect(callSettingSupport('effort', model).supported).toBe(true);
      expect(callSettingSupport('verbosity', model).supported).toBe(true);
    }
    expect(callSettingSupport('effort', { id: 'openai/gpt-4.1', provider: 'openai' } as ModelConfig).supported).toBe(false);
  });
  it('maxOutputTokens is per provider, never declared per model', () => {
    expect(callSettingSupport('maxOutputTokens', m())).toEqual({ supported: true, source: 'default' });
  });
});

import { callTierFor, callConfigWarnings, callConfigInactiveReason, effectiveCallPolicies } from './config.js';
describe('no policy on by default (ROUT-306)', () => {
  it('absent policies = none', () => {
    expect(effectiveCallPolicies({})).toEqual([]);
  });
  it('callConfigInactiveReason: off, no_policy, null', () => {
    expect(callConfigInactiveReason(undefined)).toBe('off');
    expect(callConfigInactiveReason({ enabled: false, policies: [{ type: 'tokens', enabled: true }] })).toBe('off');
    expect(callConfigInactiveReason({ enabled: true })).toBe('no_policy');
    expect(callConfigInactiveReason({ enabled: true, policies: [{ type: 'tokens', enabled: false }] })).toBe('no_policy');
    expect(callConfigInactiveReason({ enabled: true, policies: [{ type: 'tokens', enabled: true }] })).toBeNull();
  });
  it('warns no_policy_enabled only when on without a policy', () => {
    expect(callConfigWarnings({ enabled: true, tiers: {} }).map(w => w.code)).toEqual(['no_policy_enabled']);
    expect(callConfigWarnings({ enabled: false, tiers: {} })).toEqual([]);
  });
});
describe('callTierFor', () => {
  it('uses the thresholds (defaults 2000/16000) and tools force at least medium', () => {
    expect(callTierFor(1999, false, {})).toBe('low');
    expect(callTierFor(2000, false, {})).toBe('medium');
    expect(callTierFor(16000, false, {})).toBe('high');
    expect(callTierFor(10, true, {})).toBe('medium');
    expect(callTierFor(20000, true, {})).toBe('high');
    expect(callTierFor(500, false, { thresholds: { mediumFromTokens: 100 } })).toBe('medium');
  });
});
describe('callConfigWarnings', () => {
  it('coherent or empty: none', () => {
    expect(callConfigWarnings(undefined)).toEqual([]);
    expect(callConfigWarnings(cfg({ tiers: { low: { effort: 'low' }, high: { effort: 'high', maxOutputTokens: 4000 } } }))).toEqual([]);
  });
  it('low tier with effort high', () => {
    expect(callConfigWarnings(cfg({ tiers: { low: { effort: 'high' } } })).map(w => w.code)).toEqual(['low_tier_high_effort']);
  });
  it('lower tier above a higher one, also for max output tokens', () => {
    const w = callConfigWarnings(cfg({ tiers: { medium: { verbosity: 'high', maxOutputTokens: 9000 }, high: { verbosity: 'low', maxOutputTokens: 100 } } }));
    expect(w.map(x => 'setting' in x ? [x.code, x.setting, x.lower, x.higher] : [x.code])).toEqual([
      ['tier_inverted', 'maxOutputTokens', 'medium', 'high'],
      ['tier_inverted', 'verbosity', 'medium', 'high'],
    ]);
  });
});

describe('output thresholds (ROUT-841)', () => {
  const cfg = { thresholds: { mediumFromOutputTokens: 4000, highFromOutputTokens: 16000 } }
  it('the higher of input and output tier wins', () => {
    expect(callTierFor(10, false, cfg, 20000)).toBe('high')
    expect(callTierFor(10, false, cfg, 5000)).toBe('medium')
    expect(callTierFor(20000, false, cfg, 100)).toBe('high')
  })
  it('without output thresholds or without a client cap only the input counts', () => {
    expect(callTierFor(10, false, {}, 999999)).toBe('low')
    expect(callTierFor(10, false, cfg)).toBe('low')
  })
  it('medium >= high on output is invalid_thresholds on the field', () => {
    const issues = validateCallConfig({ enabled: true, tiers: {}, thresholds: { mediumFromOutputTokens: 9, highFromOutputTokens: 9 } })
    expect(issues.map(i => [i.code, i.path])).toEqual([['invalid_thresholds', 'thresholds.highFromOutputTokens']])
  })
  it('reads the cap the client asked for in every API shape', () => {
    expect(requestedOutputTokens({ max_tokens: 5 })).toBe(5)
    expect(requestedOutputTokens({ max_completion_tokens: 6 })).toBe(6)
    expect(requestedOutputTokens({ max_output_tokens: 7 })).toBe(7)
    expect(requestedOutputTokens({})).toBeUndefined()
  })
})

describe('policy mode validation', () => {
  it('mode only on llm/decision and only known values', () => {
    const v = (policies: NonNullable<CallConfig['policies']>) => validateCallConfig({ enabled: true, tiers: {}, policies }).map(i => [i.code, i.path])
    expect(v([{ type: 'llm', enabled: true, config: { model: 'm', mode: 'values' } }])).toEqual([])
    expect(v([{ type: 'tokens', enabled: true, config: { mode: 'values' } }])).toEqual([['invalid_policy_mode', 'policies.0.config.mode']])
    expect(v([{ type: 'decision', enabled: true, config: { model: 'm', mode: 'x' as never } }])).toEqual([['invalid_policy_mode', 'policies.0.config.mode']])
  })
})

describe('values mode helpers', () => {
  const tiers = { low: { effort: 'low' as const, maxOutputTokens: 512 }, medium: { effort: 'medium' as const }, high: { maxOutputTokens: 8192 } }
  const ranges = callValueRanges({ tiers })
  it('ranges come from the filled columns; unfilled settings are not managed', () => {
    expect(ranges).toEqual({ effort: [1, 2], maxOutputTokens: [512, 8192] })
  })
  it('normalizes proposals: clamp, reject, not managed, digit strings', () => {
    expect(normalizeProposedValue('maxOutputTokens', 5_000_000, ranges)).toEqual({ value: 8192, adjusted: 'clamped' })
    expect(normalizeProposedValue('maxOutputTokens', 3, ranges)).toEqual({ value: 512, adjusted: 'clamped' })
    expect(normalizeProposedValue('maxOutputTokens', '4000', ranges)).toEqual({ value: 4000 })
    for (const bad of ['abc', 12.5, -1, '4k', '12.5']) expect(normalizeProposedValue('maxOutputTokens', bad, ranges)).toEqual({ adjusted: 'rejected' })
    expect(normalizeProposedValue('effort', 'extreme', ranges)).toEqual({ adjusted: 'rejected' })
    expect(normalizeProposedValue('effort', 'high', ranges)).toEqual({ value: 'medium', adjusted: 'clamped' }) // columns low..medium
    expect(normalizeProposedValue('verbosity', 'high', ranges)).toEqual({ adjusted: 'not_managed' })
  })
  it('combines by positional weight, rounding half up (hand computed)', () => {
    const r = { effort: [1, 3] as [number, number], maxOutputTokens: [512, 4000] as [number, number] }
    // tokens(w2) low/512 + llm(w1) high/4000: effort round((2*1+1*3)/3)=round(1.67)=2, cap round((1024+4000)/3)=1675
    expect(combineCallValues([{ weight: 2, values: { effort: 'low', maxOutputTokens: 512 } }, { weight: 1, values: { effort: 'high', maxOutputTokens: 4000 } }], r))
      .toEqual({ effort: 'medium', maxOutputTokens: 1675 })
    // order inverted: effort round((1+6)/3)=round(2.33)=2, cap round((512+8000)/3)=2837
    expect(combineCallValues([{ weight: 1, values: { effort: 'low', maxOutputTokens: 512 } }, { weight: 2, values: { effort: 'high', maxOutputTokens: 4000 } }], r))
      .toEqual({ effort: 'medium', maxOutputTokens: 2837 })
    // exactly half (1.5 and 2.5) rounds up
    expect(combineCallValues([{ weight: 1, values: { effort: 'low' } }, { weight: 1, values: { effort: 'medium' } }], r)).toEqual({ effort: 'medium' })
    expect(combineCallValues([{ weight: 1, values: { effort: 'medium' } }, { weight: 1, values: { effort: 'high' } }], r)).toEqual({ effort: 'high' })
    // nobody contributes: unset
    expect(combineCallValues([{ weight: 1, values: {} }], r)).toEqual({})
  })
  it('warns when a values-mode policy has nothing to propose or a single cap', () => {
    const pol = [{ type: 'llm' as const, enabled: true, config: { model: 'm', mode: 'values' as const } }]
    expect(callConfigWarnings({ enabled: true, tiers: {}, policies: pol })).toEqual([{ code: 'values_nothing_to_propose', policy: 'llm' }])
    expect(callConfigWarnings({ enabled: true, tiers: { low: { maxOutputTokens: 900 } }, policies: pol })).toEqual([{ code: 'values_single_cap', policy: 'llm', value: 900 }])
  })
})

describe('simple call settings (ROUT-865)', () => {
  it('round trip: simple -> tiers -> simple', async () => {
    const { callSettingsFromSimple, simpleFromCallSettings } = await import('./config.js');
    for (const simple of [
      { effort: false, verbosity: false, maxOutputTokens: null },
      { effort: true, verbosity: false, maxOutputTokens: null },
      { effort: true, verbosity: true, maxOutputTokens: { min: 200, max: 4000 } },
      { effort: false, verbosity: false, maxOutputTokens: { min: 300, max: 300 } },
    ]) expect(simpleFromCallSettings(callSettingsFromSimple(simple))).toEqual(simple);
    expect(callSettingsFromSimple({ effort: true, verbosity: false, maxOutputTokens: { min: 200, max: 4000 } }).medium).toEqual({ effort: 'medium', maxOutputTokens: 2100 });
  });
  it('per-level values are custom and listed', async () => {
    const { simpleFromCallSettings, customCallSettings } = await import('./config.js');
    const t = { low: { effort: 'high' as const, maxOutputTokens: 100 }, medium: { effort: 'medium' as const, maxOutputTokens: 150 }, high: { effort: 'high' as const, maxOutputTokens: 200 } };
    expect(simpleFromCallSettings(t)).toBe('custom');
    expect(customCallSettings(t)).toEqual(['effort']);
    expect(simpleFromCallSettings({ low: { maxOutputTokens: 100 }, high: { maxOutputTokens: 300 } })).toBe('custom');
  });
  it('values mode with apply off for a setting: not_managed', async () => {
    const { callSettingsFromSimple, callValueRanges, normalizeProposedValue } = await import('./config.js');
    const ranges = callValueRanges({ tiers: callSettingsFromSimple({ effort: true, verbosity: false, maxOutputTokens: null }) });
    expect(ranges.effort).toEqual([1, 3]);
    expect(normalizeProposedValue('verbosity', 'high', ranges)).toEqual({ adjusted: 'not_managed' });
    expect(callValueRanges({ tiers: callSettingsFromSimple({ effort: false, verbosity: false, maxOutputTokens: { min: 100, max: 900 } }) }).maxOutputTokens).toEqual([100, 900]);
  });
  it('fallback validation: duplicate, empty, same as main, wrong policy', async () => {
    const { validateCallConfig } = await import('./config.js');
    const c = (config: object, type = 'llm') => validateCallConfig({ enabled: true, tiers: {}, policies: [{ type: type as 'llm', enabled: true, config: { model: 'a', ...config } }] }).map(i => i.code);
    expect(c({ fallbackModelIds: ['b', 'c'] })).toEqual([]);
    expect(c({ fallbackModelIds: ['b', 'b'] })).toEqual(['invalid_policy_fallback']);
    expect(c({ fallbackModelIds: [''] })).toEqual(['invalid_policy_fallback']);
    expect(c({ fallbackModelIds: ['a'] })).toEqual(['invalid_policy_fallback']);
    expect(c({ fallbackModelIds: ['b'] }, 'tokens')).toEqual(['invalid_policy_fallback']);
  });
});
