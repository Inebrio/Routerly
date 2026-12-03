import { describe, it, expect } from 'vitest'
import { isQuotaBasedConnection } from './config.js'

// ROUT-1058: one definition of a quota-based connection, read by routing and the surfaces.
describe('isQuotaBasedConnection', () => {
  it('a subscription provider is quota-based', () => {
    for (const providerId of ['anthropic-oauth', 'openai-oauth', 'github-copilot']) {
      expect(isQuotaBasedConnection({ providerId })).toBe(true)
    }
  })

  it('a pay-per-use provider is not, without declarations', () => {
    expect(isQuotaBasedConnection({ providerId: 'openai' })).toBe(false)
    expect(isQuotaBasedConnection({ providerId: 'deepseek', quota: {} })).toBe(false)
  })

  it('a declared non-rolling window makes any connection quota-based', () => {
    const quota = { declared: [{ window: 'unified-7d', unit: 'percent' as const, used: 20, declaredAt: '2026-12-01T00:00:00Z' }] }
    expect(isQuotaBasedConnection({ providerId: 'deepseek', quota })).toBe(true)
    expect(isQuotaBasedConnection({ providerId: 'deepseek', quota: { declared: [{ window: 'daily', unit: 'percent', used: 1, declaredAt: '2026-12-01T00:00:00Z' }] } })).toBe(true)
  })

  it('a rate-limit window (rolling) does not', () => {
    const quota = { declared: [{ window: 'requests', unit: 'units' as const, used: 5, limit: 100, declaredAt: '2026-12-01T00:00:00Z' }] }
    expect(isQuotaBasedConnection({ providerId: 'deepseek', quota })).toBe(false)
  })

  it('an explicit quotaBased wins: true on a pay-per-use provider, false on a subscription', () => {
    expect(isQuotaBasedConnection({ providerId: 'openai', quotaBased: true })).toBe(true)
    expect(isQuotaBasedConnection({ providerId: 'anthropic-oauth', quotaBased: false })).toBe(false)
  })
})
