import { describe, it, expect } from 'vitest';
import { slowProviderTimeoutWarning } from './types/config.js';

describe('slowProviderTimeoutWarning', () => {
  it('warns for low/default timeout with ollama or custom', () => {
    expect(slowProviderTimeoutWarning(2000, ['openai/gpt-4o', 'ollama/llama3'])).toBe(true);
    expect(slowProviderTimeoutWarning(undefined, ['custom/x'])).toBe(true);
  });
  it('no warning for cloud only, off, or high timeout', () => {
    expect(slowProviderTimeoutWarning(2000, ['openai/gpt-4o'])).toBe(false);
    expect(slowProviderTimeoutWarning(0, ['ollama/llama3'])).toBe(false);
    expect(slowProviderTimeoutWarning(30000, ['ollama/llama3'])).toBe(false);
  });
});
