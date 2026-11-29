import { createHash } from 'node:crypto'
import type { UserConfig } from '@routerly/shared'
import { updateConfig } from '../config/loader.js'
import { generateRawToken } from './jwt.js'

/**
 * The only owner of `UserConfig.refreshTokens` (ROUT-827): one entry per signed-in client (browser, CLI),
 * so a new login never signs the others out. Every write happens inside the locked `updateConfig('users')`.
 */
export const REFRESH_TOKENS_MAX = 10

// SHA-256 is enough: refresh tokens are random, not user-chosen passwords.
const hash = (t: string) => createHash('sha256').update(t).digest('hex')

export const findByRefreshToken = (users: UserConfig[], token: string): UserConfig | undefined => {
  const h = hash(token)
  return users.find((u) => u.refreshTokens?.some((t) => t.hash === h))
}

/** The account with no session left (pure: for callers already inside `updateConfig('users')`). */
export const withoutRefreshTokens = (user: UserConfig): UserConfig => {
  const { refreshTokens: _gone, ...rest } = user
  return rest
}

/** Add `token` as the newest entry; over the limit the oldest one goes. */
const added = (user: UserConfig, token: string, kept = user.refreshTokens ?? []): UserConfig =>
  ({ ...user, refreshTokens: [...kept, { hash: hash(token), createdAt: new Date().toISOString() }].slice(-REFRESH_TOKENS_MAX) })

/** A new session for this account. `user` is undefined when the account no longer exists. */
export async function issueRefreshToken(userId: string): Promise<{ refreshToken: string; user: UserConfig | undefined }> {
  const refreshToken = generateRawToken(40)
  let user: UserConfig | undefined
  await updateConfig('users', (users) => users.map((u) => (u.id === userId ? (user = added(u, refreshToken)) : u)))
  return { refreshToken, user }
}

/** Replace this session's token only. null = that token is not (or no longer) valid. */
export async function rotateRefreshToken(userId: string, oldToken: string): Promise<string | null> {
  const old = hash(oldToken)
  const next = generateRawToken(40)
  let rotated = false
  await updateConfig('users', (users) => users.map((u) => {
    if (u.id !== userId || !u.refreshTokens?.some((t) => t.hash === old)) return u
    rotated = true
    return added(u, next, u.refreshTokens.filter((t) => t.hash !== old))
  }))
  return rotated ? next : null
}

export async function revokeAllRefreshTokens(userId: string): Promise<void> {
  await updateConfig('users', (users) => users.map((u) => (u.id === userId ? withoutRefreshTokens(u) : u)))
}
