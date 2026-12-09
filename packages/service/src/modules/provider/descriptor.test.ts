import { describe, it, expect } from 'vitest';
import { SUBSCRIPTION_PROVIDERS } from '@routerly/shared';
import { getProviderDescriptor, isKnownProvider, providerDescriptorRegistry } from './descriptor.js';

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

describe('deepinfra (ROUT-689)', () => {
  it('has a descriptor and a catalog entry with the default endpoint', async () => {
    const { providersConf } = await import('@routerly/shared')
    expect(getProviderDescriptor('deepinfra')?.protocol).toBe('openai')
    const c = (providersConf as unknown as Record<string, { endpoint: string; models: { id: string; contextWindow: number }[] }>).deepinfra
    expect(c?.endpoint).toBe('https://api.deepinfra.com/v1/openai')
    expect(c?.models[0]?.contextWindow).toBe(1048576)
  })
})

describe('subscription providers (ROUT-1337)', () => {
  it('SUBSCRIPTION_PROVIDERS is exactly the descriptors with supportLevel oauth', () => {
    const oauth = providerDescriptorRegistry.ordered().filter(d => d.supportLevel === 'oauth').map(d => d.id);
    expect([...oauth].sort()).toEqual([...SUBSCRIPTION_PROVIDERS].sort());
  });
});
