import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { SsoConfig, UserConfig } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles, resolvePermissions } from '../auth/roles.js'
import { createSessionToken, generateRawToken } from '../auth/jwt.js'
import { logAudit } from '../audit/logger.js'
import { authorizationUrl, discover, exchangeCode, OidcError, pkcePair, verifyIdToken, type OidcMetadata } from './oidc.js'
import { groupsOf, resolveAccess, SSO_SESSION_MAX_HOURS_DEFAULT } from './mapping.js'

/** Single sign-on over OIDC (ROUT-626). Public routes `/api/auth/sso/*` (the auth hook of apiRoutes skips them) and the admin config `/api/sso/*`. */

const fail = (reply: FastifyReply, status: number, error: string, message: string, fields?: Array<{ path: string; message: string }>) =>
  reply.status(status).send({ error, message, ...(fields ? { fields } : {}) })

// ponytail: in-memory single-use state and tickets (10 min / 60 s), lost on restart; a shared store if the service ever runs clustered.
interface Pending { verifier: string; nonce: string; returnTo: string; exp: number }
const pending = new Map<string, Pending>()
const tickets = new Map<string, { userId: string; exp: number }>()
/** Test hook: the in-memory login attempts. */
export const _pendingForTests = pending
const sweep = () => { const n = Date.now(); for (const m of [pending, tickets]) for (const [k, v] of m) if (v.exp < n) m.delete(k) }

const PENDING_MAX = 10_000
const META_TTL_MS = 5 * 60_000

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

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'

const mappingSchema = z.object({
  group: z.string().trim().min(1).max(200),
  roleId: z.string().trim().min(1),
  routerIds: z.array(z.string().min(1)).max(500).default([]),
})
const configSchema = z.object({
  enabled: z.boolean(),
  issuer: z.string().trim().url().refine((u) => /^https?:\/\//.test(u), 'must be an http(s) URL'),
  clientId: z.string().trim().min(1).max(200),
  /** Omitted = keep the stored secret; '' = remove it. */
  clientSecret: z.string().max(500).optional(),
  groupsClaim: z.string().trim().min(1).max(100).optional(),
  mappings: z.array(mappingSchema).max(200),
  defaultRoleId: z.string().trim().min(1).optional(),
  sessionMaxHours: z.number().int().min(1).max(720).optional(),
}).strict()

const view = (c: SsoConfig | undefined) => {
  if (!c) return { enabled: false, issuer: '', clientId: '', clientSecretSet: false, groupsClaim: 'groups', mappings: [], sessionMaxHours: SSO_SESSION_MAX_HOURS_DEFAULT }
  const { clientSecret, ...rest } = c
  return { ...rest, groupsClaim: c.groupsClaim ?? 'groups', sessionMaxHours: c.sessionMaxHours ?? SSO_SESSION_MAX_HOURS_DEFAULT, clientSecretSet: !!clientSecret }
}

async function redirectUri(): Promise<string> {
  const base = ((await readConfig('settings')).publicUrl ?? 'http://localhost:3000').replace(/\/+$/, '')
  return `${base}/api/auth/sso/callback`
}

/** The redirect URI points at localhost but the admin is not on this machine: the IdP would send users back to the wrong place. */
const localhostWarning = (uri: string, req: FastifyRequest) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(uri) && !isLoopback(req.ip)

/**
 * Create or update the account of this IdP identity, with role and routers from its groups.
 * An existing account whose login is refused is SUSPENDED, not emptied: `routerIds: []` means every router,
 * so clearing the list would be an escalation. Role and routers stay as history; the next good login lifts it.
 */
async function provision(claims: Record<string, unknown>, cfg: SsoConfig): Promise<{ user: UserConfig } | { error: string; message: string }> {
  const access = resolveAccess(groupsOf(claims, cfg.groupsClaim ?? 'groups'), cfg)
  const roles = getEffectiveRoles(await readConfig('roles'))
  const refusal = !access
    ? { error: 'sso_no_group', message: 'Your identity provider groups are not mapped to any role' }
    : !roles.some((r) => r.id === access.roleId) ? { error: 'sso_failed', message: `Mapped role "${access.roleId}" does not exist` } : undefined
  const sub = claims['sub'] as string
  const email = [claims['email'], claims['preferred_username']].find((v): v is string => typeof v === 'string' && v.length > 0) ?? sub
  let result: { user: UserConfig } | { error: string; message: string } | undefined
  const now = new Date().toISOString()
  await updateConfig('users', (users) => {
    const i = users.findIndex((u) => u.source === 'oidc' && u.externalId === sub)
    if (refusal) {
      result = refusal
      if (i === -1 || users[i]!.suspendedAt) return users
      void logAudit({ userId: users[i]!.id, email: users[i]!.email, endpoint: 'GET /api/auth/sso/callback', action: 'sso:suspend', result: 'success', details: { reason: refusal.error } })
      return users.map((u, j) => (j === i ? { ...u, suspendedAt: now } : u))
    }
    // A local account with the same email is never taken over by an SSO identity.
    if (users.some((u, j) => j !== i && u.email.toLowerCase() === email.toLowerCase())) {
      result = { error: 'sso_failed', message: 'An account with this email already exists and is not linked to this identity provider' }
      return users
    }
    const base: UserConfig = i === -1 ? { id: randomUUID(), email, passwordHash: '', roleId: access!.roleId, routerIds: [], source: 'oidc', externalId: sub } : users[i]!
    const { suspendedAt: _lifted, ...kept } = base
    const user: UserConfig = { ...kept, email, roleId: access!.roleId, routerIds: access!.routerIds, ssoLoginAt: now }
    result = { user }
    return i === -1 ? [...users, user] : users.map((u, j) => (j === i ? user : u))
  })
  return result!
}

export const ssoRoutes: FastifyPluginAsync = async (fastify) => {
  const cached = new Map<string, { m: OidcMetadata; exp: number }>()
  /** Discovery document, cached 5 minutes; `fresh` asks the IdP again (a light check before sending the user there). */
  const meta = async (issuer: string, fresh = false) => {
    const c = cached.get(issuer)
    if (c && !fresh && c.exp > Date.now()) return c.m
    const m = await discover(issuer)
    cached.set(issuer, { m, exp: Date.now() + META_TTL_MS })
    return m
  }
  /** 429 with Retry-After when this IP is over the limit; true = answered. */
  const throttled = (req: FastifyRequest, reply: FastifyReply) => {
    const wait = rateLimited(req.ip)
    if (!wait) return false
    void reply.header('Retry-After', String(wait)).status(429).send({ error: 'rate_limited', message: 'Too many single sign-on requests: wait and try again' })
    return true
  }
  const activeConfig = async () => { const c = (await readConfig('settings')).sso; return c?.enabled ? c : undefined }

  // ─── public ─────────────────────────────────────────────────────────────────
  fastify.get('/api/auth/sso/config', async (_req, reply) => reply.send({ enabled: !!(await activeConfig()) }))

  fastify.get<{ Querystring: { return?: string } }>('/api/auth/sso/start', async (req, reply) => {
    if (throttled(req, reply)) return
    const cfg = await activeConfig()
    if (!cfg) return fail(reply, 404, 'sso_disabled', 'Single sign-on is not enabled')
    const returnTo = validReturnTo(req.query.return)
    if (!returnTo) return fail(reply, 400, 'validation_failed', 'return must be a dashboard path or a loopback address', [{ path: 'return', message: 'not allowed' }])
    sweep()
    if (pending.size >= PENDING_MAX) return fail(reply, 503, 'sso_busy', 'Too many login attempts in progress: try again in a few minutes')
    try {
      const m = await meta(cfg.issuer, true)
      const { verifier, challenge } = pkcePair()
      const state = randomBytes(24).toString('base64url')
      const nonce = randomBytes(24).toString('base64url')
      pending.set(state, { verifier, nonce, returnTo, exp: Date.now() + 600_000 })
      return reply.redirect(authorizationUrl(m, { clientId: cfg.clientId, redirectUri: await redirectUri(), state, nonce, challenge }))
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
    const refuse = (error: string, message: string) => { void logAudit({ userId: '', email: '', endpoint: 'GET /api/auth/sso/callback', action: 'sso:login', result: 'error', details: { error } }); return reply.redirect(back({ sso_error: error, sso_message: message })) }
    const cfg = await activeConfig()
    if (!cfg) return refuse('sso_disabled', 'Single sign-on is not enabled')
    if (req.query.error || !req.query.code) return refuse('sso_failed', 'The identity provider refused the login')
    try {
      const m = await meta(cfg.issuer)
      const idToken = await exchangeCode(m, { clientId: cfg.clientId, ...(cfg.clientSecret ? { clientSecret: cfg.clientSecret } : {}), redirectUri: await redirectUri(), code: req.query.code, verifier: p.verifier })
      const claims = await verifyIdToken(m, idToken, { clientId: cfg.clientId, nonce: p.nonce })
      const res = await provision(claims, cfg)
      if ('error' in res) return refuse(res.error, res.message)
      sweep()
      const ticket = randomBytes(24).toString('base64url')
      tickets.set(ticket, { userId: res.user.id, exp: Date.now() + 60_000 })
      void logAudit({ userId: res.user.id, email: res.user.email, endpoint: 'GET /api/auth/sso/callback', action: 'sso:login', result: 'success', details: { role: res.user.roleId, routers: res.user.routerIds.length } })
      return reply.redirect(back({ sso_ticket: ticket }))
    } catch (err) {
      req.log.warn({ err: (err as Error).message }, 'sso callback failed')
      return refuse(err instanceof OidcError && err.code ? err.code : 'sso_failed', err instanceof OidcError ? err.message : 'Single sign-on failed')
    }
  })

  // Same answer as POST /api/auth/login: the ticket is the proof the IdP login happened.
  fastify.post<{ Body: { ticket?: string } }>('/api/auth/sso/exchange', async (req, reply) => {
    if (throttled(req, reply)) return
    const t = req.body?.ticket ? tickets.get(req.body.ticket) : undefined
    if (!t || t.exp < Date.now()) return fail(reply, 401, 'sso_failed', 'Invalid or expired login ticket')
    tickets.delete(req.body.ticket!)
    const refreshToken = generateRawToken(40)
    let found: UserConfig | undefined
    await updateConfig('users', (users) => users.map((u) => (u.id === t.userId ? (found = { ...u, refreshTokenHash: hashToken(refreshToken) }) : u)))
    if (!found) return fail(reply, 401, 'sso_failed', 'Account not found')
    if (found.suspendedAt) return fail(reply, 401, 'account_suspended', 'This account is suspended')
    const permissions = resolvePermissions(found.roleId, getEffectiveRoles(await readConfig('roles')))
    return reply.send({ token: createSessionToken(found.id, found.roleId), refreshToken, user: { id: found.id, email: found.email, role: found.roleId, permissions, totpEnabled: false, source: 'oidc', ...(found.language ? { language: found.language } : {}) } })
  })

  // ─── admin config (settings:read / settings:write) ──────────────────────────
  const can = (req: FastifyRequest, p: 'settings:read' | 'settings:write', reply: FastifyReply) => {
    if (req.dashUser?.permissions.includes(p)) return true
    fail(reply, 403, 'Forbidden', `Required permission: ${p}`)
    return false
  }

  fastify.get('/api/sso/config', async (req, reply) => {
    if (!can(req, 'settings:read', reply)) return
    const uri = await redirectUri()
    return reply.send({ ...view((await readConfig('settings')).sso), redirectUri: uri, publicUrlWarning: localhostWarning(uri, req) })
  })

  fastify.put('/api/sso/config', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const parsed = configSchema.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, 'validation_failed', parsed.error.issues[0]!.message, parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
    const body = parsed.data
    const roles = getEffectiveRoles(await readConfig('roles'))
    const routers = new Set((await readConfig('routers')).map((r) => r.id))
    const mine = req.dashUser!.permissions
    const fields: Array<{ path: string; message: string }> = []
    const checkRole = (path: string, id: string) => {
      const role = roles.find((r) => r.id === id)
      if (!role) fields.push({ path, message: `Unknown role "${id}"` })
      // Nobody hands out a role stronger than their own through the IdP mapping.
      else if (!resolvePermissions(id, roles).every((p) => mine.includes(p))) fields.push({ path, message: `Role "${id}" has permissions you do not have` })
    }
    body.mappings.forEach((m, i) => {
      checkRole(`mappings.${i}.roleId`, m.roleId)
      m.routerIds.forEach((r, j) => { if (!routers.has(r)) fields.push({ path: `mappings.${i}.routerIds.${j}`, message: `Unknown router "${r}"` }) })
    })
    if (body.defaultRoleId) checkRole('defaultRoleId', body.defaultRoleId)
    if (fields.length) return fail(reply, 422, 'validation_failed', fields[0]!.message, fields)
    let saved!: SsoConfig
    await updateConfig('settings', (s) => {
      const secret = body.clientSecret === undefined ? s.sso?.clientSecret : body.clientSecret || undefined
      saved = {
        enabled: body.enabled, issuer: body.issuer, clientId: body.clientId, mappings: body.mappings,
        ...(secret ? { clientSecret: secret } : {}),
        ...(body.groupsClaim ? { groupsClaim: body.groupsClaim } : {}),
        ...(body.defaultRoleId ? { defaultRoleId: body.defaultRoleId } : {}),
        ...(body.sessionMaxHours ? { sessionMaxHours: body.sessionMaxHours } : {}),
      }
      return { ...s, sso: saved }
    })
    cached.clear()
    void logAudit({ userId: req.dashUser!.id, email: req.dashUser!.email, endpoint: 'PUT /api/sso/config', action: 'sso:config', result: 'success', details: { enabled: saved.enabled, mappings: saved.mappings.length } })
    const uri = await redirectUri()
    return reply.send({ ...view(saved), redirectUri: uri, publicUrlWarning: localhostWarning(uri, req) })
  })

  // Reachability check for the form: does the issuer publish a valid discovery document?
  fastify.post('/api/sso/test', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const issuer = (req.body as { issuer?: string } | undefined)?.issuer ?? (await readConfig('settings')).sso?.issuer
    if (!issuer) return fail(reply, 400, 'validation_failed', 'issuer is required', [{ path: 'issuer', message: 'required' }])
    try {
      const m = await discover(issuer)
      return reply.send({ ok: true, issuer: m.issuer, authorizationEndpoint: m.authorization_endpoint })
    } catch (err) {
      return fail(reply, 502, err instanceof OidcError && err.code ? err.code : 'sso_failed', (err as Error).message)
    }
  })
}
