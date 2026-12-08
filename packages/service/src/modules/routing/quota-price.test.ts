import { describe, it, expect, vi, beforeEach } from 'vitest';
import { providersConf, type ProviderConnection } from '@routerly/shared';

vi.mock('../catalog/fetcher.js', () => ({ catalogFetcher: { peek: vi.fn() } }));

import { catalogFetcher } from '../catalog/fetcher.js';
import { effectiveQuotaWeights, resolveQuotaPrice } from './quota-price.js';

const peek = vi.mocked(catalogFetcher.peek);
const conn = (over: Partial<ProviderConnection>): ProviderConnection =>
  ({ id: 'c1', providerId: 'anthropic-oauth', label: 'sub', credentials: {}, enabled: true, ...over }) as ProviderConnection;
const sonnet = { id: 'sub/claude-sonnet-x', upstreamModelId: 'claude-sonnet-x', cost: { inputPerMillion: 0, outputPerMillion: 0 } };
const catalog = (input?: number, output?: number) =>
  ({ anthropic: { endpoint: '', models: [{ id: 'claude-sonnet-x', ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}) }] } });

beforeEach(() => peek.mockReset().mockReturnValue(null));

describe('resolveQuotaPrice (ROUT-1061)', () => {
  it('is null for a pay-per-use connection, whatever it declares', () => {
    expect(resolveQuotaPrice(sonnet, conn({ providerId: 'anthropic' }))).toBeNull();
    expect(resolveQuotaPrice(sonnet, conn({ quotaBased: false, quotaCost: { inputPerMillion: 9, outputPerMillion: 9 } }))).toBeNull();
    expect(resolveQuotaPrice(sonnet, undefined)).toBeNull();
  });

  it('takes quotaCost first, 0 included as the operator wrote it', () => {
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice(sonnet, conn({ quotaCost: { inputPerMillion: 20, outputPerMillion: 100 } })))
      .toEqual({ reason: 'subscription', pricePerMillion: 60, costFrom: 'quotaCost' });
    expect(resolveQuotaPrice(sonnet, conn({ quotaCost: { inputPerMillion: 0, outputPerMillion: 0 } })))
      .toEqual({ reason: 'subscription', pricePerMillion: 0, costFrom: 'quotaCost' });
  });

  it('ignores a malformed stored quotaCost', () => {
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice(sonnet, conn({ quotaCost: { inputPerMillion: -1, outputPerMillion: 2 } })))
      .toMatchObject({ pricePerMillion: 9, priceProvider: 'anthropic' });
  });

  it('then the model price when above 0', () => {
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice({ id: 'm', cost: { inputPerMillion: 1, outputPerMillion: 3 } }, conn({ providerId: 'custom', quotaBased: true })))
      .toEqual({ reason: 'flag', pricePerMillion: 2, costFrom: 'model' });
  });

  it('then the pay-per-use twin of the same upstream id, from the catalog in memory', () => {
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice(sonnet, conn({})))
      .toEqual({ reason: 'subscription', pricePerMillion: 9, costFrom: 'model', priceProvider: 'anthropic' });
  });

  it('derives the upstream id from the model id when it was never set apart', () => {
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice({ id: 'sub/claude-sonnet-x', upstreamModelId: 'sub/claude-sonnet-x' }, conn({})))
      .toMatchObject({ pricePerMillion: 9 });
    expect(resolveQuotaPrice({ id: 'sub/claude-sonnet-x' }, conn({}))).toMatchObject({ pricePerMillion: 9 });
  });

  it('falls back to the bundled provider list when the catalog is not in memory or does not price the id', () => {
    const bundled = providersConf.anthropic.models.find(m => m.input > 0)!;
    const expected = (bundled.input + bundled.output) / 2;
    for (const held of [null, {}, { anthropic: { endpoint: '', models: [{ id: bundled.id }] } }]) {
      peek.mockReturnValue(held);
      expect(resolveQuotaPrice({ id: bundled.id }, conn({}))).toMatchObject({ pricePerMillion: expected, priceProvider: 'anthropic' });
    }
  });

  it('openai-oauth takes the openai list price', () => {
    peek.mockReturnValue({ openai: { endpoint: '', models: [{ id: 'gpt-x', input: 2, output: 8 }] } });
    expect(resolveQuotaPrice({ id: 'gpt-x' }, conn({ providerId: 'openai-oauth' }))).toMatchObject({ pricePerMillion: 5, priceProvider: 'openai' });
  });

  it('is unknown, never free, with no price anywhere', () => {
    const unknown = { reason: 'subscription', priceUnknown: true };
    expect(resolveQuotaPrice({ id: 'not-listed', cost: { inputPerMillion: 0, outputPerMillion: 0 } }, conn({}))).toEqual(unknown);
    // The twin lists it at 0 or without a price.
    peek.mockReturnValue(catalog(0, 0));
    expect(resolveQuotaPrice(sonnet, conn({}))).toEqual(unknown);
    peek.mockReturnValue(catalog(3));
    expect(resolveQuotaPrice(sonnet, conn({}))).toEqual(unknown);
    // github-copilot has no pay-per-use twin.
    peek.mockReturnValue(catalog(3, 15));
    expect(resolveQuotaPrice(sonnet, conn({ providerId: 'github-copilot' }))).toEqual(unknown);
  });
});

describe('effectiveQuotaWeights (ROUT-1258)', () => {
  const priced = { id: 'm', cost: { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 } };
  const price = (value: number) => ({ value, origin: 'price' });
  const unknown = { value: null, origin: 'unknown' };

  it('takes the ratio of the model price to its input price', () => {
    expect(effectiveQuotaWeights(priced, conn({ providerId: 'custom', quotaBased: true }))).toEqual({
      modelId: 'm', input: price(1), output: price(5), cacheRead: price(0.1), cacheWrite: price(1.25),
    });
  });

  it('a set weight wins per component, 0 included; the others stay from the price', () => {
    const c = conn({ providerId: 'custom', quota: { weights: { output: 0, cacheRead: 2 } } });
    expect(effectiveQuotaWeights(priced, c)).toEqual({
      modelId: 'm', input: price(1), output: { value: 0, origin: 'set' }, cacheRead: { value: 2, origin: 'set' }, cacheWrite: price(1.25),
    });
  });

  it('ignores a malformed stored weight', () => {
    const c = conn({ providerId: 'custom', quota: { weights: { output: -1, input: 'x' as unknown as number } } });
    expect(effectiveQuotaWeights(priced, c)).toMatchObject({ input: price(1), output: price(5) });
  });

  it('a subscription model without its own price takes the ratio from the pay-per-use twin', () => {
    peek.mockReturnValue({ anthropic: { endpoint: '', models: [{ id: 'claude-sonnet-x', input: 3, output: 15, cache: 0.3, cacheWrite: 3.75 }] } });
    const twin = (value: number) => ({ value, origin: 'price', priceProvider: 'anthropic' });
    expect(effectiveQuotaWeights(sonnet, conn({}))).toEqual({
      modelId: 'sub/claude-sonnet-x', input: twin(1), output: twin(5), cacheRead: twin(0.1), cacheWrite: twin(1.25),
    });
  });

  it('a price without cache prices leaves those components unknown, never 1:1', () => {
    expect(effectiveQuotaWeights({ id: 'm', cost: { inputPerMillion: 2, outputPerMillion: 8 } }, conn({ providerId: 'custom' })))
      .toEqual({ modelId: 'm', input: price(1), output: price(4), cacheRead: unknown, cacheWrite: unknown });
  });

  it('with no input price anywhere everything not set is unknown', () => {
    const c = conn({ providerId: 'github-copilot', quota: { weights: { output: 4 } } });
    expect(effectiveQuotaWeights({ id: 'x', cost: { inputPerMillion: 0, outputPerMillion: 10 } }, c)).toEqual({
      modelId: 'x', input: unknown, output: { value: 4, origin: 'set' }, cacheRead: unknown, cacheWrite: unknown,
    });
    expect(effectiveQuotaWeights({ id: 'x' }, undefined)).toMatchObject({ input: unknown, output: unknown });
  });
});
