import { describe, it, expect, vi } from 'vitest'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { contentSnapshots } from './snapshots.js'

describe('reversible PII (ROUT-565)', () => {
  const run = (policy: object) => {
    const emit = vi.fn()
    const ctx = { captureContent: true, emit, router: { pii: { policies: [policy] } },
      request: { messages: [{ role: 'user', content: 'a@x.com' }] }, result: { kind: 'json', body: { x: 'a@x.com' } } } as unknown as ProxyContext
    for (const p of contentSnapshots) void p.run(ctx)
    return emit.mock.calls.map((c) => c[0])
  }
  it('withholds the snapshots that would carry original values', () => {
    const calls = run({ target: 'request', mode: 'reversible', entities: ['EMAIL'] })
    for (const m of ['content:received', 'content:postprocessed', 'content:returned']) {
      const c = calls.find((x) => x.message === m)
      expect(c.details.withheld).toBe('reversible-pii')
      expect(c.content).toBeUndefined()
    }
    expect(calls.find((x) => x.message === 'content:from-provider').content).toBeDefined()
  })
  it('redact policies keep capturing as before', () => {
    const calls = run({ target: 'request', entities: ['EMAIL'] })
    expect(calls.find((x) => x.message === 'content:returned').content).toBeDefined()
  })
})
