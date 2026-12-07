import { describe, it, expect, vi, beforeEach } from 'vitest';
import { providersConf, type ProviderConnection } from '@routerly/shared';

vi.mock('../catalog/fetcher.js', () => ({ catalogFetcher: { peek: vi.fn() } }));

import { catalogFetcher } from '../catalog/fetcher.js';
import { resolveQuotaPrice } from './quota-price.js';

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
