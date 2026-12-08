import { describe, it, expect } from 'vitest';
import { isQuotaModel, quotaModelReason, SUBSCRIPTION_PROVIDERS } from './quota-model.js';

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
