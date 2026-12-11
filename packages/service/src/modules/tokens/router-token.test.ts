import { describe, it, expect, vi, beforeEach } from 'vitest'

const cryptoSpy = vi.hoisted(() => ({ timingSafeEqual: vi.fn(), randomBytes: vi.fn() }))
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  cryptoSpy.timingSafeEqual.mockImplementation(real.timingSafeEqual)
  cryptoSpy.randomBytes.mockImplementation(real.randomBytes as any)
  return { ...real, timingSafeEqual: cryptoSpy.timingSafeEqual, randomBytes: cryptoSpy.randomBytes }
})
vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { routerTokenIssue } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { generateRouterToken, sameToken, findByToken, findAllByToken, tokenTaken, withTokenLock, storedTokenWarnings, auditStoredTokens, warnDuplicateMatchOnce } from './router-token.js'

const mockRead = vi.mocked(readConfig as (k: string) => Promise<any>)
beforeEach(() => { cryptoSpy.timingSafeEqual.mockClear(); cryptoSpy.randomBytes.mockClear() })

describe('generateRouterToken', () => {
  it('produces 1000 tokens, all accepted by the manual-token rule and all different', () => {
    const all = Array.from({ length: 1000 }, generateRouterToken)
    expect(all.filter(t => routerTokenIssue(t) !== null)).toEqual([])
    expect(new Set(all).size).toBe(1000)
    expect(all[0]).toMatch(/^sk-rt-[0-9a-f]{64}$/)
  })

  it('draws again when the random bytes would make a weak token', () => {
    const real = cryptoSpy.randomBytes.getMockImplementation()!
    cryptoSpy.randomBytes.mockImplementationOnce(() => Buffer.alloc(32, 0xaa)) // "aaaa…": a run, refused
    const t = generateRouterToken()
    expect(routerTokenIssue(t)).toBeNull()
    expect(t).not.toBe(`sk-rt-${'aa'.repeat(32)}`)
    expect(cryptoSpy.randomBytes).toHaveBeenCalledTimes(2)
    cryptoSpy.randomBytes.mockImplementation(real)
  })
})

describe('sameToken / findByToken', () => {
  it('compares through timingSafeEqual, also for values of different length', () => {
    expect(sameToken('sk-rt-a', 'sk-rt-a')).toBe(true)
    expect(sameToken('sk-rt-a', 'sk-rt-ab')).toBe(false)
    expect(cryptoSpy.timingSafeEqual).toHaveBeenCalledTimes(2)
  })

  it('calls timingSafeEqual once per stored token, without stopping at the match', () => {
    const entries = [{ token: 'sk-rt-1' }, { token: 'sk-rt-2' }, { token: 'sk-rt-3' }, { token: 'sk-rt-4' }]
    expect(findByToken(entries, 'sk-rt-1')).toBe(entries[0])
    expect(cryptoSpy.timingSafeEqual).toHaveBeenCalledTimes(4)
    cryptoSpy.timingSafeEqual.mockClear()
    expect(findByToken(entries, 'sk-rt-x')).toBeUndefined()
    expect(cryptoSpy.timingSafeEqual).toHaveBeenCalledTimes(4)
  })

  it('skips a malformed stored entry without a string value instead of throwing', () => {
    const entries = [{ token: undefined as unknown as string }, { token: 'sk-rt-2' }]
    expect(findByToken(entries, 'sk-rt-2')).toBe(entries[1])
  })
})

describe('tokenTaken', () => {
  const data: Record<string, any[]> = {
    routers: [{ id: 'r1', tokens: [{ token: 'sk-rt-r1' }] }, { id: 'r2' }],
    experiments: [{ id: 'e1', tokens: [{ token: 'sk-rt-e1' }, { token: 'sk-rt-e2' }] }],
  }
  beforeEach(() => mockRead.mockImplementation(async (k) => data[k] ?? []))

  it('finds a value on a router or an experiment, checking every stored token', async () => {
    expect(await tokenTaken('sk-rt-r1')).toBe(true)
    expect(cryptoSpy.timingSafeEqual).toHaveBeenCalledTimes(3)
    expect(await tokenTaken('sk-rt-e2')).toBe(true)
    expect(await tokenTaken('sk-rt-new')).toBe(false)
  })
})

describe('withTokenLock', () => {
  it('runs one section at a time, in order, and survives a failing one', async () => {
    const order: string[] = []
    const slow = withTokenLock(async () => { order.push('a:start'); await new Promise(r => setTimeout(r, 20)); order.push('a:end'); return 1 })
    const fail = withTokenLock(async () => { order.push('b'); throw new Error('boom') })
    const fast = withTokenLock(async () => { order.push('c'); return 3 })
    expect(await slow).toBe(1)
    await expect(fail).rejects.toThrow('boom')
    expect(await fast).toBe(3)
    expect(order).toEqual(['a:start', 'a:end', 'b', 'c'])
  })

  it('is the same queue the configuration import takes, so imported and typed tokens exclude each other', async () => {
    const { queueTokenWrite } = await import('../api/config-import.js')
    expect(queueTokenWrite).toBe(withTokenLock)
  })
})

describe('stored token check (hand-edited files, ROUT-1026)', () => {
  const dup = `sk-rt-${'0123456789abcdef'.repeat(2)}dup`
  const files: Record<string, any[]> = {
    routers: [{ id: 'r1', tokens: [{ id: 't1', token: dup }, { id: 't2', token: 'sk-rt-api-handmade-value-0123456789' }] }, { id: 'r2' }],
    experiments: [{ id: 'e1', tokens: [{ id: 't9', token: dup }, { id: 't10', token: 42 }] }],
  }

  it('logs one line per duplicated value and per reserved prefix, with ids and never the value', async () => {
    mockRead.mockImplementation(async (k) => files[k] ?? [])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const lines = await auditStoredTokens()
    expect(lines).toHaveLength(2)
    expect(lines.find(l => l.includes('2 times'))).toContain('router r1 token t1, experiment e1 token t9')
    expect(lines.find(l => l.includes('"sk-rt-api-"'))).toContain('router r1 token t2')
    for (const l of lines) {
      expect(l).not.toContain(dup)
      expect(l).not.toContain('handmade')
    }
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })

  it('is silent on clean files', () => {
    expect(storedTokenWarnings([{ kind: 'router', id: 'r1', tokens: [{ id: 'a', token: generateRouterToken() }] }, { kind: 'experiment', id: 'e1', tokens: [{ id: 'b', token: generateRouterToken() }] }])).toEqual([])
  })

  it('flags every reserved prefix', () => {
    const tokens = ['sk-rt-mcp-', 'sk-rt-api-', 'sk-rt-mcpgw-', 'sk-rt-int-'].map((p, i) => ({ id: `t${i}`, token: `${p}x` }))
    expect(storedTokenWarnings([{ kind: 'router', id: 'r', tokens }])).toHaveLength(4)
  })
})

describe('findAllByToken / warnDuplicateMatchOnce', () => {
  it('returns every holder of a value, comparing all entries', () => {
    const entries = [{ token: 'sk-rt-1' }, { token: 'sk-rt-2' }, { token: 'sk-rt-1' }]
    expect(findAllByToken(entries, 'sk-rt-1')).toEqual([entries[0], entries[2]])
    expect(cryptoSpy.timingSafeEqual).toHaveBeenCalledTimes(3)
  })

  it('warns once per set of holders', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnDuplicateMatchOnce(['router a token 1', 'router b token 2'])
    warnDuplicateMatchOnce(['router a token 1', 'router b token 2'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('router a token 1, router b token 2')
    warn.mockRestore()
  })
})
