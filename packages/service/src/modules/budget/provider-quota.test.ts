import { describe, it, expect, afterEach } from 'vitest'
import type { ConnectionQuota, DeclaredQuotaWindow } from '@routerly/shared'
import { quotaWindowKind } from '@routerly/shared'
import type { QuotaReading } from '@routerly/shared'
import { parseProviderQuotaHeaders, recordProviderQuota, clearProviderQuota } from './provider-quota.js'
import { defaultQuotaSources, resolveQuotaWindow, listQuotaWindows, type ProviderQuotaSource } from './quota-source.js'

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
    expect(q.get('unified-5h')).toMatchObject({ unit: 'percent', limit: 100, used: 42, resetsAt: new Date(NOW + 3_600_000), readAt: NOW })
    expect(q.get('unified-7d')!.used).toBeCloseTo(90)
    expect(q.size).toBe(2)
  })

  it('reads Anthropic API limit/remaining/reset (RFC 3339)', () => {
    const q = parseProviderQuotaHeaders({
      'anthropic-ratelimit-requests-limit': '100',
      'anthropic-ratelimit-requests-remaining': '25',
      'anthropic-ratelimit-requests-reset': '2026-01-01T12:01:00Z',
    }, NOW)
    expect(q.get('requests')).toEqual({ unit: 'requests', limit: 100, used: 75, resetsAt: new Date('2026-01-01T12:01:00Z'), readAt: NOW })
  })

  it('reads OpenAI x-ratelimit headers with duration resets', () => {
    const q = parseProviderQuotaHeaders({
      'x-ratelimit-limit-requests': '200',
      'x-ratelimit-remaining-requests': '50',
      'x-ratelimit-reset-requests': '1m30s',
    }, NOW)
    expect(q.get('requests')).toEqual({ unit: 'requests', limit: 200, used: 150, resetsAt: new Date(NOW + 90_000), readAt: NOW })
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

describe('quota source chain (header > declared > measured)', () => {
  afterEach(() => clearProviderQuota())
  const now = new Date('2026-01-01T12:00:00Z')
  const hdr = (resetOffsetSec: number) => ({
    'anthropic-ratelimit-unified-5h-utilization': '0.5',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + resetOffsetSec),
  })
  const declared = (over: Partial<DeclaredQuotaWindow> = {}): ConnectionQuota => ({
    declared: [{ window: 'unified-5h', unit: 'percent', used: 80, declaredAt: '2026-01-01T11:00:00Z', ...over }],
  })
  const real = new Date()
  const MEASURED: QuotaReading = { window: 'unified-5h', kind: 'session', unit: 'usd', limit: 10, used: 1, remaining: 9, readAt: '2026-01-01T12:00:00Z', origin: 'measured' }
  /** Chain over header, declared and a measured reading (what a Limit with providerWindow always supplies). */
  const resolveQuota = (c: string | undefined, w: string, q: ConnectionQuota | undefined, at: Date, measured = true) => {
    const r = resolveQuotaWindow(defaultQuotaSources(measured ? [MEASURED] : []), { ...(c ? { connectionId: c } : {}), ...(q ? { quota: q } : {}) }, w, at)
    return { origin: r?.origin, stale: r?.stale, reading: r && r.origin !== 'measured' ? { utilization: r.used / r.limit } : null }
  }

  it('header fresh: wins over declared, not stale', () => {
    recordProviderQuota('c', hdr(3600))
    const r = resolveQuota('c', 'unified-5h', declared(), real)
    expect(r).toMatchObject({ origin: 'header', stale: false })
    expect(r.reading!.utilization).toBe(0.5)
  })
  it('header expired (past reset), declared fresh: declared, stale', () => {
    recordProviderQuota('c', hdr(3600))
    const r = resolveQuota('c', 'unified-5h', declared({ declaredAt: new Date(real.getTime() + 7_200_000).toISOString() }), new Date(real.getTime() + 7_200_000))
    expect(r).toMatchObject({ origin: 'declared', stale: true })
    expect(r.reading!.utilization).toBeCloseTo(0.8)
  })
  it('header expired by max age: degrades', () => {
    recordProviderQuota('c', hdr(3600))
    const later = new Date(real.getTime() + 120_000)
    expect(resolveQuota('c', 'unified-5h', { headerMaxAgeSec: 60 }, later)).toEqual({ origin: 'measured', stale: true, reading: null })
  })
  it('header expired, declared expired: measured, stale', () => {
    recordProviderQuota('c', hdr(3600))
    const later = new Date(real.getTime() + 7_200_000)
    expect(resolveQuota('c', 'unified-5h', declared({ ttlSec: 60 }), later)).toEqual({ origin: 'measured', stale: true, reading: null })
  })
  it('header absent, declared fresh: declared, not stale', () => {
    expect(resolveQuota('c', 'unified-5h', declared(), now)).toMatchObject({ origin: 'declared', stale: false })
  })
  it('header absent, declared expired (past its reset): measured, stale', () => {
    const q = declared({ resetsAt: '2026-01-01T11:30:00Z' })
    expect(resolveQuota('c', 'unified-5h', q, now)).toMatchObject({ origin: 'measured', stale: true })
  })
  it('header absent, declared absent: measured, not stale', () => {
    expect(resolveQuota('c', 'unified-5h', undefined, now)).toEqual({ reading: null, origin: 'measured', stale: false })
    expect(resolveQuota(undefined, 'unified-5h', declared({ declaredAt: '2026-01-01T11:59:00Z' }), now)).toMatchObject({ origin: 'declared' })
  })
  it('header disabled on the connection: ignored, never stale', () => {
    recordProviderQuota('c', hdr(3600))
    expect(resolveQuota('c', 'unified-5h', { header: false }, real)).toEqual({ reading: null, origin: 'measured', stale: false })
  })
  it('keeps per connection and never mixes them', () => {
    recordProviderQuota('c', hdr(3600))
    expect(resolveQuota('other', 'unified-5h', undefined, real).origin).toBe('measured')
  })
  it('declared absolute units', () => {
    const q = declared({ unit: 'units', used: 30, limit: 120 })
    expect(resolveQuota('c', 'unified-5h', q, now).reading!.utilization).toBe(0.25)
  })
  it('window kind from key', () => {
    expect(quotaWindowKind('unified-5h')).toBe('session')
    expect(quotaWindowKind('unified-7d')).toBe('weekly')
    expect(quotaWindowKind('requests')).toBe('rolling')
  })

  it('nothing valid and no measured reading: null (no data), not a guess', () => {
    expect(resolveQuota('c', 'unified-5h', declared({ ttlSec: 60 }), now, false)).toEqual({ origin: undefined, stale: undefined, reading: null })
  })
  it('a full reading carries unit, limit, used, remaining, reset, read time, validity and origin', () => {
    recordProviderQuota('c', { 'anthropic-ratelimit-requests-limit': '100', 'anthropic-ratelimit-requests-remaining': '25', 'anthropic-ratelimit-requests-reset': new Date(real.getTime() + 60_000).toISOString() })
    const r = resolveQuotaWindow(defaultQuotaSources(), { connectionId: 'c' }, 'requests', real)!
    expect(r).toMatchObject({ window: 'requests', kind: 'rolling', unit: 'requests', limit: 100, used: 75, remaining: 25, origin: 'header', stale: false })
    expect(Date.parse(r.resetsAt!)).toBeGreaterThan(real.getTime())
    expect(Date.parse(r.validUntil!)).toBe(Date.parse(r.resetsAt!))
    expect(r.readAt).toBeTruthy()
  })
  it('lists every window of the connection, each along the chain', () => {
    recordProviderQuota('c', hdr(3600))
    const q: ConnectionQuota = { declared: [{ window: 'unified-7d', unit: 'units', used: 5, limit: 50, declaredAt: new Date().toISOString() }] }
    const w = listQuotaWindows(defaultQuotaSources(), { connectionId: 'c', quota: q }, real)
    expect(w.map(x => [x.window, x.origin, x.kind])).toEqual([['unified-5h', 'header', 'session'], ['unified-7d', 'declared', 'weekly']])
  })
  it('a source is replaceable: a provider source answers before the header', () => {
    const provider: ProviderQuotaSource = { origin: 'provider', readings: () => [{ ...MEASURED, origin: 'provider' }] }
    expect(resolveQuotaWindow([provider, ...defaultQuotaSources()], {}, 'unified-5h', now)).toMatchObject({ origin: 'provider', stale: false })
  })
})

describe('quota of verbatim lanes and quotaReadSince (ROUT-1102)', () => {
  afterEach(() => clearProviderQuota())

  it('records the quota headers of a verbatim answer for its connection', async () => {
    const { recordQuotaFromHeaders, getProviderQuota } = await import('./provider-quota.js')
    const resetSec = Math.floor(Date.now() / 1000) + 3600
    recordQuotaFromHeaders('conn-verbatim', new Headers({ 'anthropic-ratelimit-unified-5h-utilization': '0.4', 'anthropic-ratelimit-unified-5h-reset': String(resetSec) }))
    expect(getProviderQuota('conn-verbatim').get('unified-5h')?.used).toBeCloseTo(40)
  })

  it('no connection or no quota header records nothing', async () => {
    const { recordQuotaFromHeaders, getProviderQuota } = await import('./provider-quota.js')
    recordQuotaFromHeaders(undefined, new Headers({ 'anthropic-ratelimit-unified-5h-utilization': '0.4' }))
    recordQuotaFromHeaders('conn-none', new Headers({ 'content-type': 'application/json' }))
    expect(getProviderQuota('conn-none').size).toBe(0)
  })

  it('quotaReadSince returns the windows read since the given instant, as ISO strings', async () => {
    const { recordProviderQuota, quotaReadSince } = await import('./provider-quota.js')
    const before = Date.now()
    recordProviderQuota('conn-since', { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': String(Math.floor(Date.now() / 1000) + 3600) })
    const seen = quotaReadSince('conn-since', before)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ window: 'unified-7d', unit: 'percent', used: 50, limit: 100 })
    expect(new Date(seen[0]!.readAt).getTime()).toBeGreaterThanOrEqual(before)
    expect(quotaReadSince('conn-since', Date.now() + 60_000)).toEqual([])
  })
})
