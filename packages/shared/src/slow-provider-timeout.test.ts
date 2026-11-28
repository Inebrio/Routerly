import { describe, it, expect } from 'vitest';
import { slowProviderTimeoutWarning, isLowTimeoutMs, isLocalSlowModel } from './types/config.js';

describe('slowProviderTimeoutWarning', () => {
  it('warns for low/default timeout with ollama or custom', () => {
    expect(slowProviderTimeoutWarning(2000, ['openai/gpt-4o', 'ollama/llama3'])).toBe(true);
    expect(slowProviderTimeoutWarning(undefined, ['custom/x'])).toBe(false); // default is 30 s (ROUT-555)
    expect(slowProviderTimeoutWarning(2000, ['custom/x'])).toBe(true);
  });
  it('warns for omniroute like custom (ROUT-616)', () => {
    expect(slowProviderTimeoutWarning(5000, ['omniroute/auto'])).toBe(true);
    expect(slowProviderTimeoutWarning(30000, ['omniroute/auto'])).toBe(false);
  });
  it('no warning for cloud only, off, or high timeout', () => {
    expect(slowProviderTimeoutWarning(2000, ['openai/gpt-4o'])).toBe(false);
    expect(slowProviderTimeoutWarning(0, ['ollama/llama3'])).toBe(false);
    expect(slowProviderTimeoutWarning(30000, ['ollama/llama3'])).toBe(false);
  });
});

describe('isLowTimeoutMs / isLocalSlowModel', () => {
  it('low means set and under 10s; undefined uses the 30 s default', () => {
    expect([2000, 9999].map(isLowTimeoutMs)).toEqual([true, true]);
    expect([undefined, 0, 10000, 30000].map(isLowTimeoutMs)).toEqual([false, false, false, false]);
  });
  it('local means ollama or custom provider prefix', () => {
    expect([isLocalSlowModel('ollama/llama3'), isLocalSlowModel('custom/x'), isLocalSlowModel('openai/gpt-4o')]).toEqual([true, true, false]);
  });
});
