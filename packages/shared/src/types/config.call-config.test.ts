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
