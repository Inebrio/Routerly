import { describe, it, expect } from 'vitest';
import { isQuotaProvider, PROVIDERS, QUOTA_PROVIDERS } from './config.js';

describe('quota providers (ROUT-1063)', () => {
  it('marks the OAuth subscription providers as quota providers', () => {
    expect(isQuotaProvider('anthropic-oauth')).toBe(true);
    expect(isQuotaProvider('openai-oauth')).toBe(true);
  });

  it('does not mark per-token providers, nor unknown ids', () => {
    expect(isQuotaProvider('anthropic')).toBe(false);
    expect(isQuotaProvider('openai')).toBe(false);
    expect(isQuotaProvider('')).toBe(false);
  });

  it('lists only providers the service knows', () => {
    for (const p of QUOTA_PROVIDERS) expect(PROVIDERS).toContain(p);
  });
});
