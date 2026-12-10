import { describe, it, expect } from 'vitest';
import { isSubscriptionModel, isQuotaModel, quotaModelReason, SUBSCRIPTION_PROVIDERS } from './quota-model.js';
import { isPeriodQuotaKind, quotaWindowKind } from './types/config.js';

const conn = (over: Record<string, unknown> = {}) => ({ providerId: 'openai', ...over }) as never;

describe('quotaModelReason (ROUT-1059)', () => {
  it('a subscription provider is quota based', () => {
    for (const providerId of SUBSCRIPTION_PROVIDERS) expect(quotaModelReason(conn({ providerId }))).toBe('subscription');
    expect(isQuotaModel(conn({ providerId: 'anthropic-oauth' }))).toBe(true);
  });

  it('a pay-per-use provider is not quota based by default', () => {
    expect(quotaModelReason(conn({ providerId: 'anthropic' }))).toBeNull();
    expect(quotaModelReason(conn({ providerId: 'deepseek' }))).toBeNull();
    expect(quotaModelReason(undefined)).toBeNull();
  });

  it('quotaBased true is an explicit flag on any provider', () => {
    expect(quotaModelReason(conn({ providerId: 'custom', quotaBased: true }))).toBe('flag');
  });

  it('quotaBased false excludes even a subscription provider', () => {
    expect(isQuotaModel(conn({ providerId: 'github-copilot', quotaBased: false }))).toBe(false);
  });

  it('a declared non-rolling window makes the connection quota based; a rolling one does not', () => {
    const declared = (window: string) => ({ quota: { declared: [{ window, unit: 'percent', used: 10, declaredAt: '2026-12-01T00:00:00Z' }] } });
    expect(quotaModelReason(conn({ ...declared('unified-5h') }))).toBe('declared-window');
    expect(quotaModelReason(conn({ ...declared('monthly') }))).toBe('declared-window');
    expect(quotaModelReason(conn({ ...declared('requests') }))).toBeNull();
  });
});

describe('isSubscriptionModel (ROUT-1337)', () => {
  const zero = { inputPerMillion: 0, outputPerMillion: 0, cachePerMillion: 0, cacheWritePerMillion: 0 };
  const tier = (inputPerMillion: number) => ({ metric: 'context_tokens', above: 200_000, inputPerMillion, outputPerMillion: 0 });
  const window = (inputPerMillion: number) => ({ from: '00:00', to: '24:00', timezone: 'UTC', inputPerMillion, outputPerMillion: 0 });

  it('a subscription provider with no price or an all-zero price', () => {
    for (const provider of SUBSCRIPTION_PROVIDERS) {
      expect(isSubscriptionModel({ provider })).toBe(true);
      expect(isSubscriptionModel({ provider, cost: null })).toBe(true);
      expect(isSubscriptionModel({ provider, cost: { ...zero, pricingTiers: [tier(0)], pricingSchedule: [window(0)] } })).toBe(true);
    }
  });

  it('any price above 0 (base, cache, tier, window) makes it pay per use', () => {
    const provider = 'anthropic-oauth';
    expect(isSubscriptionModel({ provider, cost: { ...zero, inputPerMillion: 1 } })).toBe(false);
    expect(isSubscriptionModel({ provider, cost: { ...zero, outputPerMillion: 1 } })).toBe(false);
    expect(isSubscriptionModel({ provider, cost: { ...zero, cachePerMillion: 0.1 } })).toBe(false);
    expect(isSubscriptionModel({ provider, cost: { ...zero, cacheWritePerMillion: 0.1 } })).toBe(false);
    expect(isSubscriptionModel({ provider, cost: { ...zero, pricingTiers: [tier(2)] } })).toBe(false);
    expect(isSubscriptionModel({ provider, cost: { ...zero, pricingSchedule: [window(0), window(3)] } })).toBe(false);
  });

  it('a pay-per-use provider is never a subscription model, even at price 0', () => {
    for (const provider of ['ollama', 'custom', 'openai', 'anthropic']) expect(isSubscriptionModel({ provider, cost: zero })).toBe(false);
  });
});

describe('balance windows (ROUT-1366)', () => {
  it('have their own kind and never make a connection quota-based', () => {
    expect(quotaWindowKind('balance')).toBe('balance');
    expect(quotaWindowKind('balance_cny')).toBe('balance');
    expect(isPeriodQuotaKind('balance')).toBe(false);
    expect(isPeriodQuotaKind('rolling')).toBe(false);
    for (const k of ['session', 'daily', 'weekly', 'monthly'] as const) expect(isPeriodQuotaKind(k)).toBe(true);
    const declared = [{ window: 'balance', unit: 'units' as const, used: 1, limit: 5, declaredAt: '2026-12-10T00:00:00Z' }];
    expect(isQuotaModel({ providerId: 'deepseek', quota: { declared } })).toBe(false);
  });
});
