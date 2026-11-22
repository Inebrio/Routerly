import { describe, it, expect } from 'vitest';
import { validateCallConfig, callSettingSupport } from './config.js';
import type { CallConfig, ModelConfig } from './config.js';

const cfg = (extra: Partial<CallConfig> = {}): CallConfig => ({ enabled: true, tiers: {}, ...extra });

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

import { callTierFor, callConfigWarnings } from './config.js';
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
    expect(w.map(x => [x.code, x.setting, x.lower, x.higher])).toEqual([
      ['tier_inverted', 'maxOutputTokens', 'medium', 'high'],
      ['tier_inverted', 'verbosity', 'medium', 'high'],
    ]);
  });
});
