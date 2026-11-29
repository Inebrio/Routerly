import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { SsoProvider, UserConfig } from '@routerly/shared'
import { isSsoAccount, ssoPlaceholderEmail, ssoProviderIdOf } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles, resolvePermissions } from '../auth/roles.js'
import { createSessionToken, generateRawToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { OidcError, pkcePair } from './oidc.js'
import { resolveAccess } from './mapping.js'
import { authenticatePassword, beginAuth, completeAuth, SsoRefusal, type Identity } from './identity.js'
import { isPasswordService } from './services/base.js'
import { SSO_SERVICES } from './services/index.js'
import { fail, providersRoutes, redirectUri } from './providers.js'
import { localLoginRoutes } from './local-login.js'

/** Single sign-on over OIDC and OAuth 2.0 with several sign-in systems at once (ROUT-626). Public routes `/api/auth/sso/*` (the auth hook of apiRoutes skips them) and the admin API `/api/sso/providers` (providers.ts). */

// ponytail: in-memory single-use state and tickets (10 min / 60 s), lost on restart; a shared store if the service ever runs clustered.
interface Pending { providerId: string; verifier: string; nonce: string; returnTo: string; exp: number }
const pending = new Map<string, Pending>()
const tickets = new Map<string, { userId: string; exp: number }>()
/** Test hook: the in-memory login attempts. */
export const _pendingForTests = pending
const sweep = () => { const n = Date.now(); for (const m of [pending, tickets]) for (const [k, v] of m) if (v.exp < n) m.delete(k) }

const PENDING_MAX = 10_000

const passwordLogin = z.object({ provider: z.string().min(1).max(40), username: z.string().trim().min(1).max(256), password: z.string().min(1).max(1024) })

// ponytail: fixed window per IP kept in memory (like `pending`), one service instance; a shared store if clustered.
const RATE_LIMIT = 30
const RATE_WINDOW_MS = 60_000
const hits = new Map<string, { n: number; reset: number }>()
/** Seconds to wait when this IP is over the limit, else 0. */
export function rateLimited(ip: string, now = Date.now()): number {
  for (const [k, v] of hits) if (v.reset <= now) hits.delete(k)
  const h = hits.get(ip)
  if (!h) { hits.set(ip, { n: 1, reset: now + RATE_WINDOW_MS }); return 0 }
  return ++h.n > RATE_LIMIT ? Math.ceil((h.reset - now) / 1000) : 0
}
export const resetRateLimit = () => hits.clear()

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex')

/** Where the browser or the CLI is sent back to: a dashboard path, or a loopback address (CLI). Nothing else: no open redirect. */
export function validReturnTo(v: string | undefined): string | null {
  if (!v) return null
  if (v.startsWith('/dashboard') && !v.startsWith('//') && !v.includes('\\')) return v
  try {
    const u = new URL(v)
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && !u.username) return u.toString()
  } catch { /* not a URL */ }
  return null
}

/** Back to the dashboard path or CLI loopback address with the given query parameters. */
function backTo(returnTo: string, params: Record<string, string>): string {
  const u = new URL(returnTo, 'http://x')
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  return returnTo.startsWith('/') ? `${u.pathname}${u.search}` : u.toString()
}


/** The login of an IdP identity could not be turned into an account. */
type Refusal = { error: string; message: string }

/**
 * Create or update the account of this IdP identity, with role and routers from its groups.
 * An existing account whose login is refused is SUSPENDED, not emptied: `routerIds: []` means every router,
 * so clearing the list would be an escalation. Role and routers stay as history; the next good login lifts it.
 * The identity is the pair (system, id at the IdP). An email belongs to one account: it is never taken over.
 */
async function provision(id: Identity, p: SsoProvider, endpoint: string): Promise<{ user: UserConfig } | Refusal> {
  const access = resolveAccess(id.groups, p, SSO_SERVICES[p.type].ignoreCase)
  const roles = getEffectiveRoles(await readConfig('roles'))
  const refusal: Refusal | undefined = !access
    ? { error: 'sso_no_group', message: 'Your identity provider groups are not mapped to any role' }
    : !roles.some((r) => r.id === access.roleId) ? { error: 'sso_failed', message: `Mapped role "${access.roleId}" does not exist` } : undefined
  let result: { user: UserConfig } | Refusal | undefined
  const now = new Date().toISOString()
  await updateConfig('users', (users) => {
    const i = users.findIndex((u) => isSsoAccount(u) && ssoProviderIdOf(u) === p.id && u.externalId === id.externalId)
    if (refusal) {
      result = refusal
      if (i === -1 || users[i]!.suspendedAt) return users
      void logAudit({ userId: users[i]!.id, email: users[i]!.email, endpoint, action: 'sso:suspend', result: 'success', details: { reason: refusal.error } })
      return users.map((u, j) => (j === i ? { ...u, suspendedAt: now } : u))
    }
    // Only a real email can collide; the service address of an account without email is unique per identity.
    if (id.email && users.some((u, j) => j !== i && u.email.toLowerCase() === id.email!.toLowerCase())) {
      result = { error: 'sso_failed', message: 'An account with this email already exists and is not linked to this sign-in system' }
      return users
    }
    const email = id.email ?? (i !== -1 ? users[i]!.email : ssoPlaceholderEmail(p.id, id.externalId))
    const base: UserConfig = i === -1 ? { id: randomUUID(), email, passwordHash: '', roleId: access!.roleId, routerIds: [], source: 'sso', ssoProviderId: p.id, externalId: id.externalId } : users[i]!
    const { suspendedAt: _lifted, ...kept } = base
    const user: UserConfig = { ...kept, email: id.email ?? kept.email, source: 'sso', ssoProviderId: p.id, roleId: access!.roleId, routerIds: access!.routerIds, ssoLoginAt: now }
    result = { user }
    return i === -1 ? [...users, user] : users.map((u, j) => (j === i ? user : u))
  })
  return result!
}

export const ssoRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(providersRoutes)
  await fastify.register(localLoginRoutes)

  /** 429 with Retry-After when this IP is over the limit; true = answered. */
  const throttled = (req: FastifyRequest, reply: FastifyReply) => {
    const wait = rateLimited(req.ip)
    if (!wait) return false
    void reply.header('Retry-After', String(wait)).status(429).send({ error: 'rate_limited', message: 'Too many single sign-on requests: wait and try again' })
    return true
  }
  const active = async () => (await readConfig('ssoProviders')).filter((p) => p.enabled)

  // ─── public ─────────────────────────────────────────────────────────────────
  fastify.get('/api/auth/sso/config', async (_req, reply) => {
    const providers = (await active()).map((p) => ({ id: p.id, label: p.label, type: p.type }))
    return reply.send({ enabled: providers.length > 0, localLogin: (await readConfig('settings')).localLogin === 'disabled' ? 'disabled' : 'enabled', providers })
  })

  fastify.get<{ Querystring: { return?: string; provider?: string } }>('/api/auth/sso/start', async (req, reply) => {
    if (throttled(req, reply)) return
    const list = await active()
    const returnTo = validReturnTo(req.query.return)
    if (!returnTo) return fail(reply, 400, 'validation_failed', 'return must be a dashboard path or a loopback address', [{ path: 'return', message: 'not allowed' }])
    if (list.length === 0) return fail(reply, 404, 'sso_disabled', 'Single sign-on is not enabled')
    const cfg = req.query.provider ? list.find((p) => p.id === req.query.provider) : list.length === 1 ? list[0] : undefined
    if (!cfg) {
      return req.query.provider
        ? fail(reply, 404, 'sso_disabled', 'This sign-in system is not enabled')
        : fail(reply, 400, 'validation_failed', `provider is required: ${list.map((p) => p.id).join(', ')}`, [{ path: 'provider', message: 'required when several sign-in systems are active' }])
    }
    if (isPasswordService(SSO_SERVICES[cfg.type])) return fail(reply, 400, 'validation_failed', 'This sign-in system takes a user name and password: use POST /api/auth/sso/login', [{ path: 'provider', message: 'not a redirect sign-in system' }])
    sweep()
    if (pending.size >= PENDING_MAX) return fail(reply, 503, 'sso_busy', 'Too many login attempts in progress: try again in a few minutes')
    try {
      const { verifier, challenge } = pkcePair()
      const state = randomBytes(24).toString('base64url')
      const nonce = randomBytes(24).toString('base64url')
      const url = await beginAuth(cfg, { redirectUri: await redirectUri(), state, nonce, challenge })
      pending.set(state, { providerId: cfg.id, verifier, nonce, returnTo, exp: Date.now() + 600_000 })
      return reply.redirect(url)
    } catch (err) {
      // Back to the login screen with a readable reason, not to a browser error page for a dead IdP.
      const e = err instanceof OidcError ? err : undefined
      return reply.redirect(backTo(returnTo, { sso_error: e?.code ?? 'sso_failed', sso_message: e?.message ?? 'Single sign-on failed' }))
    }
  })

  fastify.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/auth/sso/callback', async (req, reply) => {
    if (throttled(req, reply)) return
    const p = req.query.state ? pending.get(req.query.state) : undefined
    if (!p || p.exp < Date.now()) return fail(reply, 400, 'sso_failed', 'Unknown or expired login attempt: start again')
    pending.delete(req.query.state!)
    const back = (params: Record<string, string>) => backTo(p.returnTo, params)
    const refuse = (error: string, message: string) => { void logAudit({ userId: '', email: '', endpoint: 'GET /api/auth/sso/callback', action: 'sso:login', result: 'error', details: { error, provider: p.providerId } }); return reply.redirect(back({ sso_error: error, sso_message: message })) }
    const cfg = (await active()).find((x) => x.id === p.providerId)
    if (!cfg) return refuse('sso_disabled', 'Single sign-on is not enabled')
    if (req.query.error || !req.query.code) return refuse('sso_failed', 'The identity provider refused the login')
    try {
      const identity = await completeAuth(cfg, { redirectUri: await redirectUri(), code: req.query.code, verifier: p.verifier, nonce: p.nonce })
      const res = await provision(identity, cfg, 'GET /api/auth/sso/callback')
      if ('error' in res) return refuse(res.error, res.message)
      sweep()
      const ticket = randomBytes(24).toString('base64url')
      tickets.set(ticket, { userId: res.user.id, exp: Date.now() + 60_000 })
      void logAudit({ userId: res.user.id, email: res.user.email, endpoint: 'GET /api/auth/sso/callback', action: 'sso:login', result: 'success', details: { provider: cfg.id, role: res.user.roleId, routers: res.user.routerIds.length } })
      return reply.redirect(back({ sso_ticket: ticket }))
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'sso callback failed')
      if (err instanceof SsoRefusal) return refuse(err.code, err.message)
      return refuse(err instanceof OidcError && err.code ? err.code : 'sso_failed', err instanceof OidcError ? err.message : 'Single sign-on failed')
    }
  })

  /** Opens the dashboard session of an SSO account: same answer as POST /api/auth/login. */
  const openSession = async (userId: string, reply: FastifyReply) => {
    const refreshToken = generateRawToken(40)
    let found: UserConfig | undefined
    await updateConfig('users', (users) => users.map((u) => (u.id === userId ? (found = { ...u, refreshTokenHash: hashToken(refreshToken) }) : u)))
    if (!found) return fail(reply, 401, 'sso_failed', 'Account not found')
    if (found.suspendedAt) return fail(reply, 401, 'account_suspended', 'This account is suspended')
    const permissions = resolvePermissions(found.roleId, getEffectiveRoles(await readConfig('roles')))
    const providerId = ssoProviderIdOf(found)
    const label = (await readConfig('ssoProviders')).find((p) => p.id === providerId)?.label
    return reply.send({ token: createSessionToken(found.id, found.roleId), refreshToken, user: { id: found.id, email: found.email, role: found.roleId, permissions, totpEnabled: false, source: 'sso', ...(providerId ? { ssoProviderId: providerId } : {}), ...(label ? { ssoProviderLabel: label } : {}), ...(found.language ? { language: found.language } : {}) } })
  }

  // The ticket is the proof the IdP login happened.
  fastify.post<{ Body: { ticket?: string } }>('/api/auth/sso/exchange', async (req, reply) => {
    if (throttled(req, reply)) return
    const t = req.body?.ticket ? tickets.get(req.body.ticket) : undefined
    if (!t || t.exp < Date.now()) return fail(reply, 401, 'sso_failed', 'Invalid or expired login ticket')
    tickets.delete(req.body.ticket!)
    return openSession(t.userId, reply)
  })

  // Directory sign-in (LDAP): user name and password, no redirect.
  fastify.post('/api/auth/sso/login', async (req, reply) => {
    if (throttled(req, reply)) return
    const parsed = passwordLogin.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, 'validation_failed', 'provider, username and password are required', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
    const { provider, username, password } = parsed.data
    const cfg = (await active()).find((p) => p.id === provider)
    if (!cfg || !isPasswordService(SSO_SERVICES[cfg.type])) return fail(reply, 404, 'sso_disabled', 'This sign-in system is not enabled')
    const endpoint = 'POST /api/auth/sso/login'
    const refuse = (status: number, error: string, message: string) => {
      void logAudit({ userId: '', email: '', endpoint, action: 'sso:login', result: 'error', details: { error, provider: cfg.id } })
      return fail(reply, status, error, message)
    }
    try {
      const res = await provision(await authenticatePassword(cfg, username, password), cfg, endpoint)
      if ('error' in res) return refuse(403, res.error, res.message)
      void logAudit({ userId: res.user.id, email: res.user.email, endpoint, action: 'sso:login', result: 'success', details: { provider: cfg.id, role: res.user.roleId, routers: res.user.routerIds.length } })
      return openSession(res.user.id, reply)
    } catch (err) {
      req.log.warn({ err: (err as Error).message, provider: cfg.id }, 'sso password login failed')
      if (err instanceof SsoRefusal) return refuse(err.code === 'sso_invalid_credentials' ? 401 : 403, err.code, err.message)
      if (err instanceof OidcError) return refuse(502, err.code ?? 'sso_failed', err.message)
      return refuse(502, 'sso_failed', 'Single sign-on failed')
    }
  })
}
