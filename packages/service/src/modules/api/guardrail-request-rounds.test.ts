import { describe, it, expect } from 'vitest'
import { guardrailRuleSchema } from './schemas.js'

const rule = (extra: object) => ({ type: 'regex', target: 'request', config: { patterns: ['x'] }, ...extra })

describe('guardrail rule requestRounds (ROUT-1416)', () => {
  it.each(['every', 'first'])('accepts %s and keeps it', (v) => {
    const r = guardrailRuleSchema.safeParse(rule({ requestRounds: v }))
    expect(r.success && (r.data as { requestRounds?: string }).requestRounds).toBe(v)
  })
  it('absent stays absent (no hidden default)', () => {
    const r = guardrailRuleSchema.safeParse(rule({}))
    expect(r.success && 'requestRounds' in r.data).toBe(false)
  })
  it('rejects any other value', () => {
    expect(guardrailRuleSchema.safeParse(rule({ requestRounds: 'never' })).success).toBe(false)
  })
})
