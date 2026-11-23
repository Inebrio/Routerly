import { describe, it, expect } from 'vitest';
import { getProviderDescriptor, isKnownProvider } from './descriptor.js';

describe('providerDescriptorRegistry', () => {
  it('resolves a built-in provider id', () => {
    const d = getProviderDescriptor('anthropic');
    expect(d?.protocol).toBe('anthropic');
    expect(d?.supportLevel).toBe('native');
  });

  it('describes omniroute as a generic OpenAI-compatible server (ROUT-616)', () => {
    expect(isKnownProvider('omniroute')).toBe(true);
    expect(getProviderDescriptor('omniroute')).toMatchObject({ label: 'OmniRoute', protocol: 'openai', supportLevel: 'compatible' });
  });

  it('reports unknown ids', () => {
    expect(isKnownProvider('anthropic')).toBe(true);
    expect(isKnownProvider('not-a-provider')).toBe(false);
  });
});
