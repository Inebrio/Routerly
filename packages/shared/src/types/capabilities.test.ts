import { describe, it, expect } from 'vitest';
import { normalizeCapabilities } from './config.js';

describe('normalizeCapabilities', () => {
  it('maps legacy functionCalling to tools', () => {
    expect(normalizeCapabilities({ functionCalling: false, vision: true })).toEqual({ tools: false, vision: true });
  });
  it('lets tools win over functionCalling', () => {
    expect(normalizeCapabilities({ tools: true, functionCalling: false })).toEqual({ tools: true });
  });
  it('passes undefined through and leaves canonical input alone', () => {
    expect(normalizeCapabilities(undefined)).toBeUndefined();
    expect(normalizeCapabilities({ thinking: false })).toEqual({ thinking: false });
  });
});

describe('hasPrice', () => {
  it('absent cost = not tracked; 0 = free', async () => {
    const { hasPrice } = await import('./config.js');
    expect(hasPrice({})).toBe(false);
    expect(hasPrice({ cost: undefined })).toBe(false);
    expect(hasPrice({ cost: { inputPerMillion: 0, outputPerMillion: 0 } })).toBe(true);
  });
});

describe('isDecisionModel', () => {
  it('is true only for decision models; absent or chat models are false', async () => {
    const { isDecisionModel } = await import('./config.js');
    expect(isDecisionModel({ capabilities: { decision: true } })).toBe(true);
    expect(isDecisionModel({ capabilities: { embedding: true } })).toBe(false);
    expect(isDecisionModel({})).toBe(false);
    expect(isDecisionModel(undefined)).toBe(false);
  });
});
