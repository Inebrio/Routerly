import { describe, it, expect, afterEach } from 'vitest'
import { parseProviderQuotaHeaders, recordProviderQuota, getProviderQuota, clearProviderQuota } from './provider-quota.js'

const NOW = Date.parse('2026-01-01T12:00:00Z')

describe('parseProviderQuotaHeaders', () => {
  it('reads Anthropic subscription windows (utilization + unix reset)', () => {
    const q = parseProviderQuotaHeaders({
      'anthropic-ratelimit-unified-5h-utilization': '0.42',
      'anthropic-ratelimit-unified-5h-reset': String(NOW / 1000 + 3600),
      'anthropic-ratelimit-unified-7d-utilization': '0.9',
      'anthropic-ratelimit-unified-7d-reset': String(NOW / 1000 + 86400),
      'content-type': 'application/json',
    }, NOW)
    expect(q.get('unified-5h')).toEqual({ utilization: 0.42, resetsAt: new Date(NOW + 3_600_000) })
    expect(q.get('unified-7d')!.utilization).toBe(0.9)
    expect(q.size).toBe(2)
  })

  it('reads Anthropic API limit/remaining/reset (RFC 3339)', () => {
    const q = parseProviderQuotaHeaders({
      'anthropic-ratelimit-requests-limit': '100',
      'anthropic-ratelimit-requests-remaining': '25',
      'anthropic-ratelimit-requests-reset': '2026-01-01T12:01:00Z',
    }, NOW)
    expect(q.get('requests')).toEqual({ utilization: 0.75, resetsAt: new Date('2026-01-01T12:01:00Z') })
  })

  it('reads OpenAI x-ratelimit headers with duration resets', () => {
    const q = parseProviderQuotaHeaders({
      'x-ratelimit-limit-requests': '200',
      'x-ratelimit-remaining-requests': '50',
      'x-ratelimit-reset-requests': '1m30s',
    }, NOW)
    expect(q.get('requests')).toEqual({ utilization: 0.75, resetsAt: new Date(NOW + 90_000) })
  })

  it('ignores incomplete or garbage values', () => {
    const q = parseProviderQuotaHeaders({
      'anthropic-ratelimit-unified-5h-utilization': 'abc',
      'anthropic-ratelimit-unified-5h-reset': '1',
      'x-ratelimit-limit-tokens': '100',
      'authorization': 'Bearer secret',
    }, NOW)
    expect(q.size).toBe(0)
  })
})

describe('provider quota store', () => {
  afterEach(() => clearProviderQuota())
  it('keeps per model, drops windows already past their reset', () => {
    const future = String(Math.floor(Date.now() / 1000) + 3600)
    recordProviderQuota('m', { 'anthropic-ratelimit-unified-5h-utilization': '0.5', 'anthropic-ratelimit-unified-5h-reset': future })
    expect(getProviderQuota('m', 'unified-5h')!.utilization).toBe(0.5)
    expect(getProviderQuota('other', 'unified-5h')).toBeNull()
    expect(getProviderQuota('m', 'unified-5h', new Date(Date.now() + 7_200_000))).toBeNull()
  })
})
