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
