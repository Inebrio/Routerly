import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { SsoProvider, UserConfig } from '@routerly/shared'
import { isDeviceLoginOn, isSsoAccount, ssoPlaceholderEmail, ssoProviderIdOf } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles, resolvePermissions } from '../auth/roles.js'
import { createSessionToken } from '../auth/jwt.js'
import { issueRefreshToken } from '../auth/refresh-tokens.js'
import { logAudit } from '../audit/logger.js'
import { publicRedirectUri } from '../../lib/public-url.js'
import { createDevice, devices, findByUserCode, polledTooFast, typedHere, typedHereCookie, DEVICE_TTL_S, type DeviceLogin } from './device.js'
import { OidcError, pkcePair } from './oidc.js'
import { resolveAccess } from './mapping.js'
import { authenticatePassword, beginAuth, completeAuth, SsoRefusal, type Identity } from './identity.js'
import { isPasswordService } from './services/base.js'
import { SSO_SERVICES } from './services/index.js'
import { fail, providersRoutes, redirectUri } from './providers.js'
import { localLoginRoutes } from './local-login.js'

/** Single sign-on over OIDC and OAuth 2.0 with several sign-in systems at once (ROUT-626). Public routes `/api/auth/sso/*`, command line device flow included (ROUT-827, device.ts) (the auth hook of apiRoutes skips them) and the admin API `/api/sso/providers` (providers.ts). */

// ponytail: in-memory single-use state and tickets (10 min / 60 s), lost on restart; a shared store if the service ever runs clustered.
interface Pending { providerId: string; verifier: string; nonce: string; returnTo: string; exp: number; /** `deviceCode` of the command line sign-in this login approves. */ device?: string }
const pending = new Map<string, Pending>()
const tickets = new Map<string, { userId: string; exp: number }>()
/** Test hook: the in-memory login attempts. */
export const _pendingForTests = pending
export const _devicesForTests = devices
const sweep = () => { const n = Date.now(); for (const m of [pending, tickets, devices]) for (const [k, v] of m) if (v.exp < n) m.delete(k) }

export const PENDING_MAX = 10_000

const passwordLogin = z.object({ provider: z.string().min(1).max(40), username: z.string().trim().min(1).max(256), password: z.string().min(1).max(1024) })

// ponytail: fixed window per IP kept in memory (like `pending`), one service instance; a shared store if clustered.
const RATE_LIMIT = 30
const RATE_WINDOW_MS = 60_000
const DEVICE_PAGE = '/dashboard/login?device'
const short = (v: unknown) => (typeof v === 'string' ? v.slice(0, 100) : '')
const busy = (reply: FastifyReply) => fail(reply, 503, 'sso_busy', 'Too many login attempts in progress: try again in a few minutes')
const deviceExpired = 'This code is unknown, expired or already used: start again from the command line'
const unconfirmed = 'Type the code on this page, in this browser, before you sign in'
const loginOff = 'Command line sign-in without a browser is turned off for this sign-in system'

const hits = new Map<string, { n: number; reset: number }>()
/** Seconds to wait when this IP is over the limit, else 0. */
export function rateLimited(ip: string, now = Date.now()): number {
  for (const [k, v] of hits) if (v.reset <= now) hits.delete(k)
  const h = hits.get(ip)
  if (!h) { hits.set(ip, { n: 1, reset: now + RATE_WINDOW_MS }); return 0 }
  return ++h.n > RATE_LIMIT ? Math.ceil((h.reset - now) / 1000) : 0
}
export const resetRateLimit = () => hits.clear()

/** The answer of a finished SSO login, the same as POST /api/auth/login: used by the ticket exchange and by the device flow. */
async function openSession(reply: FastifyReply, userId: string) {
  const known = (await readConfig('users')).find((u) => u.id === userId)
  if (!known) return fail(reply, 401, 'sso_failed', 'Account not found')
  if (known.suspendedAt) return fail(reply, 401, 'account_suspended', 'This account is suspended')
  const { refreshToken, user } = await issueRefreshToken(userId)
  if (!user) return fail(reply, 401, 'sso_failed', 'Account not found')
  const permissions = resolvePermissions(user.roleId, getEffectiveRoles(await readConfig('roles')))
  const providerId = ssoProviderIdOf(user)
  const label = (await readConfig('ssoProviders')).find((p) => p.id === providerId)?.label
  return reply.send({ token: createSessionToken(user.id, user.roleId), refreshToken, user: { id: user.id, email: user.email, role: user.roleId, permissions, totpEnabled: false, source: 'sso', ...(providerId ? { ssoProviderId: providerId } : {}), ...(label ? { ssoProviderLabel: label } : {}), ...(user.language ? { language: user.language } : {}) } })
}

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
    const providers = (await active()).map((p) => ({ id: p.id, label: p.label, type: p.type, deviceLogin: isDeviceLoginOn(p) }))
    return reply.send({ enabled: providers.length > 0, localLogin: (await readConfig('settings')).localLogin === 'disabled' ? 'disabled' : 'enabled', providers })
  })

  fastify.get<{ Querystring: { return?: string; provider?: string; device?: string } }>('/api/auth/sso/start', async (req, reply) => {
    if (throttled(req, reply)) return
    const list = await active()
    const { device: userCode, provider } = req.query
    let device: DeviceLogin | undefined
    let cfg: SsoProvider | undefined
    let returnTo: string
    if (userCode !== undefined) {
      if (req.query.return !== undefined) return fail(reply, 400, 'validation_failed', 'use either return or device', [{ path: 'device', message: 'not with return' }])
      returnTo = DEVICE_PAGE
      const no = (error: string, message: string) => reply.redirect(backTo(DEVICE_PAGE, { sso_error: error, sso_message: message }))
      sweep()
      device = findByUserCode(userCode)
      if (!device || device.status !== 'pending') return no('sso_device_expired', deviceExpired)
      if (!typedHere(device, req.headers.cookie)) return no('sso_device_unconfirmed', unconfirmed)
      if (provider && provider !== device.providerId) return no('sso_device_provider_mismatch', 'The command line asked for another sign-in system')
      cfg = list.find((p) => p.id === device!.providerId)
      if (!cfg || !isDeviceLoginOn(cfg)) return no('sso_device_login_off', loginOff)
    } else {
      const to = validReturnTo(req.query.return)
      if (!to) return fail(reply, 400, 'validation_failed', 'return must be a dashboard path or a loopback address', [{ path: 'return', message: 'not allowed' }])
      returnTo = to
      if (list.length === 0) return fail(reply, 404, 'sso_disabled', 'Single sign-on is not enabled')
      cfg = provider ? list.find((p) => p.id === provider) : list.length === 1 ? list[0] : undefined
      if (!cfg) {
        return provider
          ? fail(reply, 404, 'sso_disabled', 'This sign-in system is not enabled')
          : fail(reply, 400, 'validation_failed', `provider is required: ${list.map((p) => p.id).join(', ')}`, [{ path: 'provider', message: 'required when several sign-in systems are active' }])
      }
    }
    if (isPasswordService(SSO_SERVICES[cfg.type])) return fail(reply, 400, 'validation_failed', 'This sign-in system takes a user name and password: use POST /api/auth/sso/login', [{ path: 'provider', message: 'not a redirect sign-in system' }])
    sweep()
    if (pending.size >= PENDING_MAX) return busy(reply)
    try {
      const { verifier, challenge } = pkcePair()
      const state = randomBytes(24).toString('base64url')
      const nonce = randomBytes(24).toString('base64url')
      const url = await beginAuth(cfg, { redirectUri: await redirectUri(), state, nonce, challenge })
      pending.set(state, { providerId: cfg.id, verifier, nonce, returnTo, exp: Date.now() + 600_000, ...(device ? { device: device.deviceCode } : {}) })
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
    const audit = (action: string, result: 'success' | 'error', user: { id: string; email: string } | undefined, details: Record<string, unknown>) =>
      void logAudit({ userId: user?.id ?? '', email: user?.email ?? '', endpoint: 'GET /api/auth/sso/callback', action, result, details })
    const via = p.device ? { via: 'device', ip: req.ip } : {}
    /** The command line sign-in this login approves, while it can still change. */
    const device = () => { sweep(); return p.device ? devices.get(p.device) : undefined }
    const expired = () => reply.redirect(back({ sso_error: 'sso_device_expired', sso_message: deviceExpired }))
    const refuse = (error: string, message: string) => {
      audit('sso:login', 'error', undefined, { error, provider: p.providerId, ...via })
      const d = device()
      if (d?.status === 'pending') {
        Object.assign(d, { status: 'denied', refusal: { error, message } })
        audit('sso:device_denied', 'success', undefined, { error, provider: p.providerId, ip: req.ip })
      }
      return reply.redirect(back({ sso_error: error, sso_message: message }))
    }
    if (p.device) {
      const d = device()
      if (!d || d.status === 'denied') return expired()
      // Not the browser where the code was typed: refuse without touching the pending sign-in.
      if (!typedHere(d, req.headers.cookie)) {
        audit('sso:login', 'error', undefined, { error: 'sso_device_unconfirmed', provider: p.providerId, ...via })
        return reply.redirect(back({ sso_error: 'sso_device_unconfirmed', sso_message: unconfirmed }))
      }
    }
    const cfg = (await active()).find((x) => x.id === p.providerId)
    if (!cfg) return refuse('sso_disabled', 'Single sign-on is not enabled')
    if (p.device && !isDeviceLoginOn(cfg)) return refuse('sso_device_login_off', loginOff)
    if (req.query.error || !req.query.code) return refuse('sso_failed', 'The identity provider refused the login')
    try {
      const identity = await completeAuth(cfg, { redirectUri: await redirectUri(), code: req.query.code, verifier: p.verifier, nonce: p.nonce })
      const res = await provision(identity, cfg, 'GET /api/auth/sso/callback')
      if ('error' in res) return refuse(res.error, res.message)
      const details = { provider: cfg.id, role: res.user.roleId, routers: res.user.routerIds.length, ...via }
      if (p.device) {
        // Checked after the awaits: the code may have expired or been decided by another tab in the meantime.
        const d = device()
        if (!d || d.status === 'denied' || (d.status === 'approved' && d.userId !== res.user.id)) return expired()
        Object.assign(d, { status: 'approved', userId: res.user.id })
        audit('sso:login', 'success', res.user, details)
        // No ticket: the dashboard session of this browser does not change.
        return reply.redirect(back({ sso_device: 'approved' }))
      }
      sweep()
      const ticket = randomBytes(24).toString('base64url')
      tickets.set(ticket, { userId: res.user.id, exp: Date.now() + 60_000 })
      audit('sso:login', 'success', res.user, details)
      return reply.redirect(back({ sso_ticket: ticket }))
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'sso callback failed')
      if (err instanceof SsoRefusal) return refuse(err.code, err.message)
      return refuse(err instanceof OidcError && err.code ? err.code : 'sso_failed', err instanceof OidcError ? err.message : 'Single sign-on failed')
    }
  })

  // ─── command line sign-in without a local browser (ROUT-827) ────────────────
  fastify.post<{ Body: { provider?: unknown; client?: { version?: unknown; host?: unknown } } | null }>('/api/auth/sso/device', async (req, reply) => {
    if (throttled(req, reply)) return
    const list = await active()
    if (list.length === 0) return fail(reply, 404, 'sso_disabled', 'Single sign-on is not enabled')
    const wanted = req.body?.provider
    const on = list.filter(isDeviceLoginOn)
    const unknown = () => fail(reply, 400, 'validation_failed', 'Unknown or inactive sign-in system', [{ path: 'provider', message: 'unknown' }])
    let cfg: SsoProvider | undefined
    if (wanted !== undefined) {
      cfg = list.find((p) => p.id === wanted)
      if (!cfg) return unknown()
      if (!isDeviceLoginOn(cfg)) return fail(reply, 422, 'sso_device_login_off', loginOff)
    } else {
      if (on.length === 0) return fail(reply, 422, 'sso_device_login_off', loginOff)
      if (on.length > 1) return fail(reply, 400, 'validation_failed', `provider is required: ${on.map((p) => p.id).join(', ')}`, [{ path: 'provider', message: 'required when several sign-in systems allow it' }])
      cfg = on[0]!
    }
    sweep()
    if (devices.size >= PENDING_MAX) return busy(reply)
    const client = { version: short(req.body?.client?.version), host: short(req.body?.client?.host) }
    const d = createDevice({ providerId: cfg.id, providerLabel: cfg.label, requestIp: req.ip, client })
    void logAudit({ userId: '', email: '', endpoint: 'POST /api/auth/sso/device', action: 'sso:device_requested', result: 'success', details: { provider: cfg.id, ip: req.ip, client } })
    // No pre-filled link on purpose: a code that travels in a URL is a phishing link (RFC 8628 §5.4).
    return reply.send({ deviceCode: d.deviceCode, userCode: d.userCode, verificationUri: await publicRedirectUri(DEVICE_PAGE), expiresIn: DEVICE_TTL_S, interval: d.interval })
  })

  fastify.post<{ Body: { userCode?: unknown } | null }>('/api/auth/sso/device/lookup', async (req, reply) => {
    if (throttled(req, reply)) return
    sweep()
    const d = findByUserCode(req.body?.userCode)
    if (!d || d.status !== 'pending') return fail(reply, 404, 'sso_device_expired', deviceExpired)
    const { providerId, providerLabel, requestedAt, requestIp, client } = d
    void reply.header('set-cookie', typedHereCookie(d, (await publicRedirectUri('')).startsWith('https:')))
    return reply.send({ providerId, providerLabel, requestedAt, requestIp, client })
  })

  // Not throttled per address (several command lines behind one NAT): the limit is per device code.
  fastify.post<{ Body: { deviceCode?: unknown } | null }>('/api/auth/sso/device/token', async (req, reply) => {
    sweep()
    const code = req.body?.deviceCode
    const d = typeof code === 'string' ? devices.get(code) : undefined
    if (!d) return fail(reply, 401, 'sso_device_expired', deviceExpired)
    if (polledTooFast(d)) return fail(reply, 429, 'sso_device_slow_down', 'Polling too fast: wait longer between requests')
    if (d.status === 'pending') return fail(reply, 400, 'sso_device_pending', 'Waiting for the sign-in in the browser')
    devices.delete(d.deviceCode) // single use
    if (d.status === 'denied') return fail(reply, 401, 'sso_device_denied', d.refusal!.message)
    return openSession(reply, d.userId!)
  })

  // Same answer as POST /api/auth/login: the ticket is the proof the IdP login happened.
  fastify.post<{ Body: { ticket?: string } }>('/api/auth/sso/exchange', async (req, reply) => {
    if (throttled(req, reply)) return
    const t = req.body?.ticket ? tickets.get(req.body.ticket) : undefined
    if (!t || t.exp < Date.now()) return fail(reply, 401, 'sso_failed', 'Invalid or expired login ticket')
    tickets.delete(req.body.ticket!)
    return openSession(reply, t.userId)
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
      return openSession(reply, res.user.id)
    } catch (err) {
      req.log.warn({ err: (err as Error).message, provider: cfg.id }, 'sso password login failed')
      if (err instanceof SsoRefusal) return refuse(err.code === 'sso_invalid_credentials' ? 401 : 403, err.code, err.message)
      if (err instanceof OidcError) return refuse(502, err.code ?? 'sso_failed', err.message)
      return refuse(502, 'sso_failed', 'Single sign-on failed')
    }
  })
}
