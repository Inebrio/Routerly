import { describe, it, expect } from 'vitest'
import { policyConfigFields } from './schemas.js'

const fields = (config: unknown) => policyConfigFields([{ type: 'llm', enabled: true, config }] as never).map((f) => f.path)

describe('llm policy memoryCacheTtl validation (ROUT-1409)', () => {
  it.each(['off', '5m', '1h'])('accepts %s', (v) => expect(fields({ memoryCacheTtl: v })).toEqual([]))
  it('accepts it absent', () => expect(fields({})).toEqual([]))
  it.each(['2h', 5, null, ''])('rejects %j with the field path', (v) => expect(fields({ memoryCacheTtl: v })).toEqual(['policies[0].config.memoryCacheTtl']))
})
