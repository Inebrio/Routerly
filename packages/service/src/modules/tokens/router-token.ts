import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { ROUTER_TOKEN_ISSUE_MESSAGE, ROUTER_TOKEN_PREFIX, routerTokenIssue, type RouterTokenIssue } from '@routerly/shared'
import { readConfig } from '../config/loader.js'

/**
 * Router and experiment tokens (ROUT-1313): the one generator, the constant-time
 * comparison every lookup uses, and the system-wide uniqueness check of a manual value.
 */

/** A new random token; drawn again in the rare case it breaks the manual-token rule (a run of 6), so every token passes it. */
export function generateRouterToken(): string {
  for (;;) {
    const raw = `${ROUTER_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`
    if (routerTokenIssue(raw) === null) return raw
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest()

/** Constant-time equality: hashing first gives timingSafeEqual two buffers of the same length whatever the inputs. */
export function sameToken(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b))
}

/** The entry holding `value`, comparing against every entry with no early exit, so the time does not tell where (or whether) it matched. */
export function findByToken<T extends { token: string }>(entries: readonly T[], value: string): T | undefined {
  let found: T | undefined
  // A malformed stored entry (no string value, e.g. a hand-edited file) is skipped, as `===` did, instead of failing every request.
  for (const e of entries) if (typeof e.token === 'string' && sameToken(e.token, value) && !found) found = e
  return found
}

/** True when a router or an experiment already holds `value`. Revoked tokens are deleted, so their values are free again. */
export async function tokenTaken(value: string): Promise<boolean> {
  const [routers, experiments] = await Promise.all([readConfig('routers'), readConfig('experiments')])
  const all = [...routers.flatMap(r => r.tokens ?? []), ...experiments.flatMap(e => e.tokens ?? [])]
  return findByToken(all, value) !== undefined
}

// shortcut: in-process lock, the service runs as one process (same as audit/logger.ts, sso/routes.ts); a cluster would need a file lock spanning routers.json and experiments.json.
let tail: Promise<unknown> = Promise.resolve()

/** Runs token creations one at a time, so "check uniqueness, then write" cannot interleave across routers.json and experiments.json. */
export function withTokenLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(fn, fn)
  tail = run.catch(() => undefined)
  return run
}

/** Error-contract body of a refused manual value: constant message per code, `fields` on `token`, never the value. */
export function tokenErrorBody(code: RouterTokenIssue | 'token_taken') {
  const message = ROUTER_TOKEN_ISSUE_MESSAGE[code]
  return { error: code, message, fields: [{ path: 'token', message }] }
}

/**
 * Adds a token to a router or an experiment. With a manual `value` the format is checked
 * (400) and, under the lock, its uniqueness across routers and experiments (409); without
 * one a token is generated. `save` writes the token and may throw as the route does (404).
 */
export async function issueRouterToken<T>(value: string | undefined, save: (raw: string) => Promise<T>):
  Promise<{ ok: true; raw: string; saved: T } | { ok: false; status: 400 | 409; body: ReturnType<typeof tokenErrorBody> }> {
  if (value === undefined) {
    const raw = generateRouterToken()
    return { ok: true, raw, saved: await save(raw) }
  }
  const issue = routerTokenIssue(value)
  if (issue) return { ok: false, status: 400, body: tokenErrorBody(issue) }
  return withTokenLock(async () => {
    if (await tokenTaken(value)) return { ok: false as const, status: 409 as const, body: tokenErrorBody('token_taken') }
    return { ok: true as const, raw: value, saved: await save(value) }
  })
}
