import { describe, it, expect } from 'vitest';
import { capabilitiesSchema, toStoredCapabilities } from './capabilities.js';

const parse = (input: unknown) => toStoredCapabilities(capabilitiesSchema.parse(input));

describe('toStoredCapabilities (ROUT-1105)', () => {
  it('stores decision only when declared true: a chat model can become a decision model, and back', () => {
    expect(parse({ decision: true, json: true })).toEqual({ json: true, decision: true });
    expect(parse({ decision: false, json: true })).toEqual({ json: true });
    expect(parse({ decision: false })).toBeUndefined();
    expect(parse({})).toBeUndefined();
  });
  it('keeps the legacy functionCalling as tools next to decision', () => {
    expect(parse({ functionCalling: true, decision: true })).toEqual({ tools: true, decision: true });
  });
});

describe('capabilitiesSchema thinkingLevel (ROUT-1322)', () => {
  it('accepts a known level next to thinking and refuses an unknown one', () => {
    expect(parse({ thinking: true, thinkingLevel: 'high' })).toEqual({ thinking: true, thinkingLevel: 'high' });
    expect(capabilitiesSchema.safeParse({ thinkingLevel: 'max' }).success).toBe(false);
    expect(capabilitiesSchema.safeParse({ thinkingLevel: true }).success).toBe(false);
  });
});
