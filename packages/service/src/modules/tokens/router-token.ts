import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { ROUTER_TOKEN_PREFIX, ROUTER_TOKEN_RESERVED_PREFIXES, routerTokenIssue, routerTokenIssueParams, type RouterTokenIssue } from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { apiError, onField } from '../../lib/api-error.js'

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

/** Every entry holding `value`, comparing against every entry with no early exit, so the time does not tell where (or whether) it matched. */
export function findAllByToken<T extends { token: string }>(entries: readonly T[], value: string): T[] {
  // A malformed stored entry (no string value, e.g. a hand-edited file) is skipped, as `===` did, instead of failing every request.
  return entries.filter(e => typeof e.token === 'string' && sameToken(e.token, value))
}

/** The first entry holding `value`, in constant time (see findAllByToken). */
export function findByToken<T extends { token: string }>(entries: readonly T[], value: string): T | undefined {
  return findAllByToken(entries, value)[0]
}

const warnedDuplicates = new Set<string>()

/**
 * Logs, once per set of holders, that a request token matched more than one stored entry
 * (only a hand-edited file can do that): the first holder keeps authenticating, as before.
 * `holders` name router/experiment ids and token ids, never the value.
 */
export function warnDuplicateMatchOnce(holders: string[]): void {
  const key = holders.join(', ')
  if (warnedDuplicates.has(key)) return
  warnedDuplicates.add(key)
  console.warn(`[tokens] a request token matches ${holders.length} stored tokens (${key}); it authenticates as the first. Revoke the duplicates.`)
}

type Holder = { kind: 'router' | 'experiment'; id: string; tokens?: readonly { id: string; token: string }[] }

/**
 * Findings on routers.json and experiments.json as stored, which hand edits can put out of
 * the rules the routes enforce: one line per value held by more than one token (routers and
 * experiments together) and per value with another credential's reserved prefix. Each line
 * names router/experiment and token ids, never the value.
 */
export function storedTokenWarnings(holders: readonly Holder[]): string[] {
  const byValue = new Map<string, string[]>()
  const lines: string[] = []
  for (const h of holders) {
    for (const t of h.tokens ?? []) {
      if (typeof t.token !== 'string') continue
      const where = `${h.kind} ${h.id} token ${t.id}`
      // Grouped by digest, so the map never holds the value itself.
      const key = digest(t.token).toString('hex')
      byValue.set(key, [...(byValue.get(key) ?? []), where])
      const reserved = ROUTER_TOKEN_RESERVED_PREFIXES.find(p => t.token.startsWith(p))
      if (reserved) lines.push(`[tokens] ${where} starts with "${reserved}", a prefix reserved to another credential type, so it can be taken for one. Revoke it and create a new one.`)
    }
  }
  for (const where of byValue.values()) {
    if (where.length > 1) lines.push(`[tokens] the same token value is stored ${where.length} times (${where.join(', ')}); requests authenticate as the first. Revoke the duplicates.`)
  }
  return lines
}

/** Startup check of the stored tokens (see storedTokenWarnings): logs only, never refuses to start nor changes a file. */
export async function auditStoredTokens(): Promise<string[]> {
  const [routers, experiments] = await Promise.all([readConfig('routers'), readConfig('experiments')])
  const lines = storedTokenWarnings([
    ...routers.map(r => ({ kind: 'router' as const, id: r.id, tokens: r.tokens })),
    ...experiments.map(e => ({ kind: 'experiment' as const, id: e.id, tokens: e.tokens })),
  ])
  for (const line of lines) console.warn(line)
  return lines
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
  // The params of each code are checked against its sentence in shared (router-token.test.ts).
  return onField(apiError(code, routerTokenIssueParams(code) as never), 'token')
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
