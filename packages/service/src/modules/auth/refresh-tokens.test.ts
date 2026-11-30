import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const store: Record<string, any> = {}
let queue: Promise<unknown> = Promise.resolve()
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? [])),
  // Serialised like the real file lock.
  updateConfig: vi.fn((k: string, fn: (c: any) => any) => (queue = queue.then(async () => (store[k] = await fn(structuredClone(store[k] ?? [])))))),
}))
const backup = vi.fn(async () => 'bak')
vi.mock('../config/backup.js', () => ({ backupConfigFile: (...a: unknown[]) => backup(...(a as [])) }))
const audit = vi.fn(async () => {})
vi.mock('../audit/logger.js', () => ({ logAudit: (...a: unknown[]) => audit(...(a as [])) }))
let n = 0
vi.mock('./jwt.js', () => ({ generateRawToken: () => `t${++n}` }))

import { findByRefreshToken, issueRefreshToken, REFRESH_TOKENS_MAX, revokeAllRefreshTokens, rotateRefreshToken } from './refresh-tokens.js'
import { migrateRefreshTokens } from './migrate-refresh-tokens.js'

const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const users = () => store['users'] as any[]
const owner = (t: string) => findByRefreshToken(users(), t)?.id

beforeEach(() => {
  n = 0
  backup.mockClear(); audit.mockClear()
  store['users'] = [{ id: 'a' }, { id: 'b' }]
})

describe('refresh tokens, one per client (ROUT-827)', () => {
  it('concurrent logins keep every session, and concurrent refreshes keep them all valid', async () => {
    const issued = await Promise.all([1, 2, 3, 4, 5].map(() => issueRefreshToken('a')))
    expect(users()[0].refreshTokens).toHaveLength(5)
    const rotated = await Promise.all(issued.map((i) => rotateRefreshToken('a', i.refreshToken)))
    expect(users()[0].refreshTokens).toHaveLength(5)
    for (const t of rotated) expect(owner(t!)).toBe('a')
    for (const i of issued) expect(owner(i.refreshToken)).toBeUndefined()
    expect(users()[1].refreshTokens).toBeUndefined()
  })
  it(`the ${REFRESH_TOKENS_MAX + 1}th login drops the oldest session only`, async () => {
    const issued = []
    for (let i = 0; i <= REFRESH_TOKENS_MAX; i++) issued.push((await issueRefreshToken('a')).refreshToken)
    expect(users()[0].refreshTokens).toHaveLength(REFRESH_TOKENS_MAX)
    expect(owner(issued[0]!)).toBeUndefined()
    expect(owner(issued[1]!)).toBe('a')
  })
  it('a token already used or unknown does not rotate', async () => {
    const { refreshToken } = await issueRefreshToken('a')
    await rotateRefreshToken('a', refreshToken)
    expect(await rotateRefreshToken('a', refreshToken)).toBeNull()
    expect(users()[0].refreshTokens).toHaveLength(1)
  })
  it('revoke removes every session of that account only', async () => {
    await issueRefreshToken('a'); await issueRefreshToken('b')
    await revokeAllRefreshTokens('a')
    expect(users()[0].refreshTokens).toBeUndefined()
    expect(users()[1].refreshTokens).toHaveLength(1)
  })
  it('nothing outside this module writes the list', () => {
    const src = fileURLToPath(new URL('../..', import.meta.url))
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(d, e.name)] : []))
    const writers = walk(src)
      // `refreshTokens: _r` is the destructure that strips the field from API answers.
      .filter((f) => /refreshTokens\??\s*(:(?!\s*_)|=(?!=))|refreshTokenHash/.test(readFileSync(f, 'utf-8')))
      .map((f) => relative(src, f).split(sep).join('/'))
    expect(writers.sort()).toEqual(['modules/auth/migrate-refresh-tokens.ts', 'modules/auth/refresh-tokens.ts'])
  })
})

describe('migrateRefreshTokens', () => {
  const old = { id: 'o', email: 'o@x.test', passwordHash: '', roleId: 'viewer', routerIds: ['r'], source: 'oidc', externalId: 's', refreshTokenHash: sha('open-session') }
  it('keeps the open session, removes the old field, backs up and audits; a second run does nothing', async () => {
    store['users'] = [structuredClone(old), { id: 'p', roleId: 'admin' }]
    expect(await migrateRefreshTokens()).toBe(1)
    expect(users()[0]).toMatchObject({ source: 'oidc', routerIds: ['r'], refreshTokens: [{ hash: sha('open-session') }] })
    expect('refreshTokenHash' in users()[0]).toBe(false)
    expect(users()[1]).toEqual({ id: 'p', roleId: 'admin' })
    expect(owner('open-session')).toBe('o')
    expect(backup).toHaveBeenCalledWith('users', 'refresh-tokens')
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'config:migrate' }))
    backup.mockClear()
    const before = JSON.stringify(store)
    expect(await migrateRefreshTokens()).toBe(0)
    expect(JSON.stringify(store)).toBe(before)
    expect(backup).not.toHaveBeenCalled()
  })
})
