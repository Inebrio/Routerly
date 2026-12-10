import { describe, it, expect } from 'vitest';
import { thinkingAllowed, thinkingLevelAllowed, reasoningSettingError, ollamaThinkingLevels, effectiveReasoning, type DetectedDefaults } from './reasoning.js';

const at = '2026-12-09T00:00:00.000Z';
const notReasoning: DetectedDefaults = { thinking: false, source: 'ollama', at };
const qwen3: DetectedDefaults = { thinking: true, source: 'ollama', at };
const gptoss: DetectedDefaults = { thinking: true, levels: ['low', 'medium', 'high'], source: 'ollama', at };
const lowOnly: DetectedDefaults = { thinking: true, levels: ['low'], source: 'ollama', at };

describe('thinkingAllowed / thinkingLevelAllowed', () => {
  it('only an explicit detected false excludes', () => {
    expect(thinkingAllowed(undefined)).toBe(true);
    expect(thinkingAllowed(qwen3)).toBe(true);
    expect(thinkingAllowed(notReasoning)).toBe(false);
  });
  it('levels: absent detection or unknown levels allow, listed levels restrict', () => {
    expect(thinkingLevelAllowed('low', undefined)).toBe(true);
    expect(thinkingLevelAllowed('high', qwen3)).toBe(true);
    expect(thinkingLevelAllowed('medium', gptoss)).toBe(true);
    expect(thinkingLevelAllowed('high', lowOnly)).toBe(false);
    expect(thinkingLevelAllowed('low', notReasoning)).toBe(false);
  });
});

describe('ollamaThinkingLevels', () => {
  it('maps a known architecture and leaves the others boolean', () => {
    expect(ollamaThinkingLevels('gptoss')).toEqual(['low', 'medium', 'high']);
    expect(ollamaThinkingLevels('qwen3')).toBeUndefined();
    expect(ollamaThinkingLevels(undefined)).toBeUndefined();
  });
});

describe('reasoningSettingError', () => {
  it('refuses a new thinking:true on a model Ollama declares not reasoning', () => {
    expect(reasoningSettingError({ thinking: true }, undefined, notReasoning)).toEqual({ path: 'capabilities.thinking', message: expect.any(String) });
    expect(reasoningSettingError({ thinking: true }, { thinking: false }, notReasoning)?.path).toBe('capabilities.thinking');
  });
  it('never blocks an unchanged stored value nor other capabilities', () => {
    expect(reasoningSettingError({ thinking: true, tools: true }, { thinking: true }, notReasoning)).toBeNull();
    expect(reasoningSettingError({ thinking: false, vision: true }, undefined, notReasoning)).toBeNull();
    expect(reasoningSettingError({ thinkingLevel: 'high' }, { thinkingLevel: 'high' }, notReasoning)).toBeNull();
  });
  it('checks a new thinkingLevel against the detected levels', () => {
    expect(reasoningSettingError({ thinkingLevel: 'low' }, undefined, notReasoning)?.path).toBe('capabilities.thinkingLevel');
    expect(reasoningSettingError({ thinkingLevel: 'high' }, undefined, lowOnly)?.path).toBe('capabilities.thinkingLevel');
    expect(reasoningSettingError({ thinkingLevel: 'high' }, undefined, qwen3)).toBeNull();
    expect(reasoningSettingError({ thinkingLevel: 'medium' }, undefined, gptoss)).toBeNull();
    expect(reasoningSettingError({ thinkingLevel: 'low' }, undefined, undefined)).toBeNull();
  });
  it('accepts anything when nothing was detected (non-Ollama, never reached)', () => {
    expect(reasoningSettingError({ thinking: true, thinkingLevel: 'high' }, undefined, undefined)).toBeNull();
    expect(reasoningSettingError(undefined, { thinking: true }, notReasoning)).toBeNull();
  });
});

const det_ = (thinking: boolean, levels?: DetectedDefaults['levels']): DetectedDefaults =>
  ({ thinking, ...(levels ? { levels } : {}), source: 'ollama', at });

describe('effectiveReasoning', () => {
  it('detected not reasoning: unsupported, no levels', () => {
    expect(effectiveReasoning({ detectedDefaults: det_(false) })).toMatchObject({ supported: false, levels: null, origin: 'detected', default: false, defaultLevel: null, storedIgnored: false });
  });
  it('detected with levels exposes them; without levels they stay undeclared', () => {
    expect(effectiveReasoning({ detectedDefaults: det_(true, ['low', 'high']) })).toMatchObject({ supported: true, levels: ['low', 'high'], origin: 'detected' });
    expect(effectiveReasoning({ detectedDefaults: det_(true) })).toMatchObject({ supported: true, levels: null, origin: 'detected' });
  });
  it('no detection: catalog value, else unknown', () => {
    expect(effectiveReasoning({ catalogCapabilities: { thinking: true } })).toMatchObject({ supported: true, levels: null, origin: 'catalog', defaultOrigin: 'catalog' });
    expect(effectiveReasoning({})).toMatchObject({ supported: null, levels: null, origin: 'unset', defaultOrigin: 'unset', default: false });
  });
  it('a manual pin sets defaultOrigin but never the support', () => {
    expect(effectiveReasoning({ stored: { thinking: true, thinkingLevel: 'high' }, capabilitiesPinned: true }))
      .toMatchObject({ supported: null, origin: 'unset', default: true, defaultLevel: 'high', defaultOrigin: 'manual', storedIgnored: false });
  });
  it('flags a stored value the detection excludes', () => {
    expect(effectiveReasoning({ stored: { thinking: true }, detectedDefaults: det_(false) })).toMatchObject({ default: true, storedIgnored: true });
    expect(effectiveReasoning({ stored: { thinkingLevel: 'high' }, detectedDefaults: det_(true, ['low']) })).toMatchObject({ defaultLevel: 'high', storedIgnored: true });
    expect(effectiveReasoning({ stored: { thinkingLevel: 'low' }, detectedDefaults: det_(true, ['low']) }).storedIgnored).toBe(false);
  });
});
