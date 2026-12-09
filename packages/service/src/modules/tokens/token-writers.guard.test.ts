import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Guard (ROUT-1026): a router or experiment token value is written only by the paths that
 * check it (format, reserved prefixes, uniqueness under the token lock). A new path that
 * stores a value must be added here on purpose, after it goes through those checks.
 */
const SRC = fileURLToPath(new URL('../../', import.meta.url))

/** The reviewed writers of router/experiment token values. */
const ALLOWED = new Set([
  'modules/tokens/router-token.ts', // generator and issueRouterToken (lock + uniqueness)
  'modules/api/api.ts', // router creation, passthrough router, POST /api/routers/:id/tokens
  'modules/api/experiments.ts', // experiment creation, POST /api/experiments/:id/tokens
  'modules/api/config-import.ts', // import: assertTokensFree under queueTokenWrite (= withTokenLock)
])
/** Files that write routers/experiments and carry a `token:` key that is not a stored value. */
const NOT_A_STORED_VALUE: Record<string, string> = {
  'modules/experiments/judge.ts': 'passes the request RequestToken (ctx.token) to the judge call',
}

const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .map(f => f.split('\\').join('/'))
  .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts') && !f.startsWith('test-support/'))

const WRITES_ROUTERS_OR_EXPERIMENTS = /(writeConfig|updateConfig)\(\s*'(routers|experiments)'|queueTokenWrite\(|withTokenLock\(/
// An object key `token:` set to something other than undefined, a zod schema or a type.
const TOKEN_KEY = /(?<![\w$.'"-])token:\s*(?!undefined\b|z\.|string\b|RouterToken\b|RequestToken\b|\{ type:)\S/

describe('router/experiment token writers', () => {
  it('builds a token value from the sk-rt- prefix only in tokens/router-token.ts', () => {
    const builders = sources.filter(f => /`sk-rt-\$\{|\$\{ROUTER_TOKEN_PREFIX\}/.test(readFileSync(join(SRC, f), 'utf8')))
    expect(builders).toEqual(['modules/tokens/router-token.ts'])
  })

  it('assigns `token:` in a file that writes routers or experiments only in the reviewed writers and migrations', () => {
    const offenders = sources.filter(f => {
      if (ALLOWED.has(f) || f in NOT_A_STORED_VALUE || /(^|\/)migrat/.test(f)) return false
      const text = readFileSync(join(SRC, f), 'utf8')
      return WRITES_ROUTERS_OR_EXPERIMENTS.test(text) && text.split('\n').some(l => !/^\s*(\/\/|\*)/.test(l) && TOKEN_KEY.test(l))
    })
    expect(offenders, 'a new path stores a router/experiment token value: route it through issueRouterToken / withTokenLock, then list it in ALLOWED').toEqual([])
  })

  it('detects an unreviewed writer (the guard is not vacuous)', () => {
    const text = "await updateConfig('routers', rs => rs.map(r => ({ ...r, tokens: [{ id: 'x', token: raw }] })))"
    expect(WRITES_ROUTERS_OR_EXPERIMENTS.test(text) && TOKEN_KEY.test(text)).toBe(true)
    expect(TOKEN_KEY.test('{ ...t, token: undefined }')).toBe(false)
  })
})
