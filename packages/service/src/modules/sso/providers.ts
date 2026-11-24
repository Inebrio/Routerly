import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { SsoProvider, SsoProviderView, UserConfig } from '@routerly/shared'
import { isSsoAccount, normalizeSsoParams, ssoIdentityKeys, ssoProviderIdOf, ssoTypeOf, SSO_MAX_HOURS_RANGE } from '@routerly/shared'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles, resolvePermissions } from '../auth/roles.js'
import { logAudit } from '../audit/logger.js'
import { encryptCredential } from '../../lib/crypto-cred.js'
import { localLoginRisk } from './guards.js'
import { testProvider, clearMetaCache } from './identity.js'

/** Admin API of the sign-in systems (ROUT-626): `/api/sso/providers`. Permissions `settings:read` / `settings:write`. */

export const fail = (reply: FastifyReply, status: number, error: string, message: string, fields?: Array<{ path: string; message: string }>) =>
  reply.status(status).send({ error, message, ...(fields ? { fields } : {}) })

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'

export async function redirectUri(): Promise<string> {
  const base = ((await readConfig('settings')).publicUrl ?? 'http://localhost:3000').replace(/\/+$/, '')
  return `${base}/api/auth/sso/callback`
}

/** The redirect URI points at localhost but the admin is not on this machine: the IdP would send users back to the wrong place. */
const localhostWarning = (uri: string, req: FastifyRequest) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(uri) && !isLoopback(req.ip)

export const providerView = (p: SsoProvider, users: UserConfig[], uri: string, warn: boolean): SsoProviderView => {
  const { clientSecret, ...rest } = p
  return { ...rest, clientSecretSet: !!clientSecret, redirectUri: uri, publicUrlWarning: warn, linkedAccounts: users.filter((u) => isSsoAccount(u) && ssoProviderIdOf(u) === p.id).length }
}

const mappingSchema = z.object({
  group: z.string().trim().min(1).max(200),
  roleId: z.string().trim().min(1),
  routerIds: z.array(z.string().min(1)).max(500).default([]),
})
const base = {
  label: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  params: z.record(z.string().max(100), z.string().max(500)),
  clientId: z.string().trim().min(1).max(300),
  /** Omitted = keep the stored secret; '' = remove it. */
  clientSecret: z.string().max(1000),
  mappings: z.array(mappingSchema).max(200),
  defaultRoleId: z.string().trim().min(1).nullable(),
  groupsClaim: z.string().trim().min(1).max(100).nullable(),
  scopes: z.string().trim().min(1).max(300).nullable(),
  sessionMaxHours: z.number().int().min(SSO_MAX_HOURS_RANGE.min).max(SSO_MAX_HOURS_RANGE.max).nullable(),
}
const createSchema = z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/, 'id must be lowercase letters, digits and dashes'), type: z.string(), ...base })
  .partial({ enabled: true, params: true, clientSecret: true, mappings: true, defaultRoleId: true, groupsClaim: true, scopes: true, sessionMaxHours: true }).strict()
const patchSchema = z.object(base).partial().strict().refine((b) => Object.keys(b).length > 0, 'At least one field must be provided')

type Issue = { path: string; message: string }

/** Role and router checks shared by create and update: the role exists and nobody hands out a role stronger than their own. */
async function checkAccess(req: FastifyRequest, mappings: SsoProvider['mappings'], defaultRoleId: string | undefined): Promise<Issue[]> {
  const roles = getEffectiveRoles(await readConfig('roles'))
  const routers = new Set((await readConfig('routers')).map((r) => r.id))
  const mine = req.dashUser!.permissions
  const fields: Issue[] = []
  const checkRole = (path: string, id: string) => {
    if (!roles.some((r) => r.id === id)) fields.push({ path, message: `Unknown role "${id}"` })
    else if (!resolvePermissions(id, roles).every((p) => mine.includes(p))) fields.push({ path, message: `Role "${id}" has permissions you do not have` })
  }
  mappings.forEach((m, i) => {
    checkRole(`mappings.${i}.roleId`, m.roleId)
    m.routerIds.forEach((r, j) => { if (!routers.has(r)) fields.push({ path: `mappings.${i}.routerIds.${j}`, message: `Unknown router "${r}"` }) })
  })
  if (defaultRoleId) checkRole('defaultRoleId', defaultRoleId)
  return fields
}

/** With "only SSO" on, a change that leaves nobody able to sign in is refused. */
async function onlySsoGuard(next: SsoProvider[]): Promise<{ field: string; message: string } | null> {
  if ((await readConfig('settings')).localLogin !== 'disabled') return null
  return localLoginRisk(next, await readConfig('users'), getEffectiveRoles(await readConfig('roles')))
}

export const providersRoutes: FastifyPluginAsync = async (fastify) => {
  const can = (req: FastifyRequest, p: 'settings:read' | 'settings:write', reply: FastifyReply) => {
    if (req.dashUser?.permissions.includes(p)) return true
    fail(reply, 403, 'Forbidden', `Required permission: ${p}`)
    return false
  }
  const audit = (req: FastifyRequest, action: string, details: Record<string, unknown>) =>
    void logAudit({ userId: req.dashUser!.id, email: req.dashUser!.email, endpoint: `${req.method} ${req.url.split('?')[0]}`, action, result: 'success', details })
  const find = async (id: string) => (await readConfig('ssoProviders')).find((p) => p.id === id)
  const present = async (req: FastifyRequest, p: SsoProvider) => { const uri = await redirectUri(); return providerView(p, await readConfig('users'), uri, localhostWarning(uri, req)) }

  /** The address to register at the identity provider: needed before the first system exists (the form shows it). */
  fastify.get('/api/sso/redirect-uri', async (req, reply) => {
    if (!can(req, 'settings:read', reply)) return
    const uri = await redirectUri()
    return reply.send({ redirectUri: uri, publicUrlWarning: localhostWarning(uri, req) })
  })

  fastify.get('/api/sso/providers', async (req, reply) => {
    if (!can(req, 'settings:read', reply)) return
    const [list, users, uri] = await Promise.all([readConfig('ssoProviders'), readConfig('users'), redirectUri()])
    const warn = localhostWarning(uri, req)
    return reply.send(list.map((p) => providerView(p, users, uri, warn)))
  })

  fastify.get<{ Params: { id: string } }>('/api/sso/providers/:id', async (req, reply) => {
    if (!can(req, 'settings:read', reply)) return
    const p = await find(req.params.id)
    return p ? reply.send(await present(req, p)) : fail(reply, 404, 'sso_provider_not_found', `Sign-in system "${req.params.id}" not found`)
  })

  fastify.post('/api/sso/providers', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const parsed = createSchema.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, 'validation_failed', parsed.error.issues[0]!.message, parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
    const b = parsed.data
    const d = ssoTypeOf(b.type)
    if (!d) return fail(reply, 400, 'validation_failed', `Unknown type "${b.type}"`, [{ path: 'type', message: 'unknown' }])
    const { params, issues } = normalizeSsoParams(d.type, b.params ?? {})
    const fields: Issue[] = [...issues, ...(await checkAccess(req, b.mappings ?? [], b.defaultRoleId ?? undefined))]
    if (d.secretRequired && !b.clientSecret) fields.push({ path: 'clientSecret', message: 'required for this provider' })
    if (fields.length) return fail(reply, 422, 'validation_failed', fields[0]!.message, fields)
    const users = await readConfig('users')
    let created!: SsoProvider
    let exists = false
    await updateConfig('ssoProviders', (list) => {
      // An id that accounts still cite (a deleted system) is never reused: they would be handed to a different IdP.
      if (list.some((p) => p.id === b.id) || users.some((u) => ssoProviderIdOf(u) === b.id)) { exists = true; return list }
      created = {
        id: b.id, label: b.label, type: d.type, enabled: b.enabled ?? false, params, clientId: b.clientId,
        ...(b.clientSecret ? { clientSecret: encryptCredential(b.clientSecret) } : {}),
        mappings: b.mappings ?? [],
        ...(b.defaultRoleId ? { defaultRoleId: b.defaultRoleId } : {}),
        ...(b.groupsClaim ? { groupsClaim: b.groupsClaim } : {}),
        ...(b.scopes ? { scopes: b.scopes } : {}),
        ...(b.sessionMaxHours ? { sessionMaxHours: b.sessionMaxHours } : {}),
      }
      return [...list, created]
    })
    if (exists) return fail(reply, 409, 'sso_provider_exists', `A sign-in system with id "${b.id}" already exists or was used by accounts`, [{ path: 'id', message: 'already used' }])
    audit(req, 'sso:provider_create', { id: created.id, type: created.type })
    return reply.status(201).send(await present(req, created))
  })

  fastify.patch<{ Params: { id: string } }>('/api/sso/providers/:id', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const cur = await find(req.params.id)
    if (!cur) return fail(reply, 404, 'sso_provider_not_found', `Sign-in system "${req.params.id}" not found`)
    const parsed = patchSchema.safeParse(req.body)
    if (!parsed.success) return fail(reply, 400, 'validation_failed', parsed.error.issues[0]!.message, parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
    const b = parsed.data
    const d = ssoTypeOf(cur.type)!
    const fields: Issue[] = []
    let params = cur.params
    if (b.params) {
      const n = normalizeSsoParams(cur.type, { ...cur.params, ...b.params })
      fields.push(...n.issues)
      params = n.params
    }
    const mappings = b.mappings ?? cur.mappings
    const defaultRoleId = b.defaultRoleId === undefined ? cur.defaultRoleId : b.defaultRoleId ?? undefined
    if (b.mappings || b.defaultRoleId) fields.push(...await checkAccess(req, mappings, defaultRoleId))
    const linked = (await readConfig('users')).filter((u) => isSsoAccount(u) && ssoProviderIdOf(u) === cur.id).length
    const identityChanged = ssoIdentityKeys(cur.type).some((k) => params[k] !== cur.params[k]) || (b.clientId !== undefined && b.clientId !== cur.clientId)
    if (linked > 0) for (const k of ssoIdentityKeys(cur.type)) if (params[k] !== cur.params[k]) fields.push({ path: `params.${k}`, message: 'locked while accounts are linked: to connect another identity provider create a new sign-in system' })
    if (fields.length) return fail(reply, 422, fields.some((f) => f.message.startsWith('locked')) ? 'sso_identity_locked' : 'validation_failed', fields[0]!.message, fields)
    const secretChanged = b.clientSecret !== undefined
    if (d.secretRequired && b.clientSecret === '') return fail(reply, 422, 'validation_failed', 'client secret is required for this provider', [{ path: 'clientSecret', message: 'required for this provider' }])
    const { clientSecret: oldSecret, lastTest: _t, ...keep } = cur
    const secret = b.clientSecret === undefined ? oldSecret : b.clientSecret ? encryptCredential(b.clientSecret) : undefined
    // JSON round trip drops the keys set to undefined (a field the admin cleared).
    const cleaned = JSON.parse(JSON.stringify({
      ...keep, params,
      label: b.label ?? cur.label, enabled: b.enabled ?? cur.enabled, clientId: b.clientId ?? cur.clientId, mappings,
      ...(secret ? { clientSecret: secret } : {}),
      ...(defaultRoleId ? { defaultRoleId } : { defaultRoleId: undefined }),
      ...(b.groupsClaim === undefined ? {} : b.groupsClaim ? { groupsClaim: b.groupsClaim } : { groupsClaim: undefined }),
      ...(b.scopes === undefined ? {} : b.scopes ? { scopes: b.scopes } : { scopes: undefined }),
      ...(b.sessionMaxHours === undefined ? {} : b.sessionMaxHours ? { sessionMaxHours: b.sessionMaxHours } : { sessionMaxHours: undefined }),
      // A test is only worth something for the configuration it was run on.
      ...(cur.lastTest && !identityChanged && !secretChanged && b.scopes === undefined && b.groupsClaim === undefined ? { lastTest: cur.lastTest } : {}),
    })) as SsoProvider
    const all = (await readConfig('ssoProviders')).map((p) => (p.id === cur.id ? cleaned : p))
    const risk = await onlySsoGuard(all)
    if (risk) return fail(reply, 422, 'local_login_unsafe', risk.message, [{ path: risk.field, message: risk.message }])
    await updateConfig('ssoProviders', (list) => list.map((p) => (p.id === cur.id ? cleaned : p)))
    clearMetaCache()
    audit(req, 'sso:provider_update', { id: cur.id, fields: Object.keys(b) })
    return reply.send(await present(req, cleaned))
  })

  fastify.delete<{ Params: { id: string } }>('/api/sso/providers/:id', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const cur = await find(req.params.id)
    if (!cur) return fail(reply, 404, 'sso_provider_not_found', `Sign-in system "${req.params.id}" not found`)
    const risk = await onlySsoGuard((await readConfig('ssoProviders')).filter((p) => p.id !== cur.id))
    if (risk) return fail(reply, 422, 'local_login_unsafe', risk.message, [{ path: risk.field, message: risk.message }])
    // Accounts of a deleted system are suspended, not emptied: `routerIds: []` means every router.
    const now = new Date().toISOString()
    let suspended = 0
    await updateConfig('users', (users) => users.map((u) => {
      if (!isSsoAccount(u) || ssoProviderIdOf(u) !== cur.id || u.suspendedAt) return u
      suspended++
      void logAudit({ userId: u.id, email: u.email, endpoint: `DELETE /api/sso/providers/${cur.id}`, action: 'sso:suspend', result: 'success', details: { reason: 'sso_provider_deleted' } })
      const { refreshTokenHash: _gone, ...rest } = u
      return { ...rest, suspendedAt: now }
    }))
    await updateConfig('ssoProviders', (list) => list.filter((p) => p.id !== cur.id))
    clearMetaCache()
    audit(req, 'sso:provider_delete', { id: cur.id, suspended })
    return reply.status(204).send()
  })

  const runTest = async (reply: FastifyReply, p: SsoProvider) => {
    const r = await testProvider(p)
    return reply.send({ ok: r.ok, message: r.message, at: new Date().toISOString() })
  }
  /** Test a saved system and remember the result (needed by "only SSO"). */
  fastify.post<{ Params: { id: string } }>('/api/sso/providers/:id/test', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const cur = await find(req.params.id)
    if (!cur) return fail(reply, 404, 'sso_provider_not_found', `Sign-in system "${req.params.id}" not found`)
    const r = await testProvider(cur)
    const lastTest = { ok: r.ok, at: new Date().toISOString(), message: r.message }
    await updateConfig('ssoProviders', (list) => list.map((p) => (p.id === cur.id ? { ...p, lastTest } : p)))
    return reply.send(lastTest)
  })
  /** Test a form that is not saved yet (type + params): nothing is stored. */
  fastify.post('/api/sso/providers/test', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const b = (req.body ?? {}) as { type?: string; params?: Record<string, string> }
    const d = b.type ? ssoTypeOf(b.type) : undefined
    if (!d) return fail(reply, 400, 'validation_failed', 'type is required', [{ path: 'type', message: 'unknown' }])
    const { params, issues } = normalizeSsoParams(d.type, b.params ?? {})
    if (issues.length) return fail(reply, 422, 'validation_failed', issues[0]!.message, issues)
    return runTest(reply, { id: 'draft', label: 'draft', type: d.type, enabled: true, params, clientId: 'draft', mappings: [] })
  })

  // Old single-provider API: clients must move.
  const moved = (_req: FastifyRequest, reply: FastifyReply) => fail(reply, 410, 'sso_api_moved', 'The single sign-on configuration moved to /api/sso/providers: update the CLI (routerly sso list)')
  fastify.get('/api/sso/config', moved)
  fastify.put('/api/sso/config', moved)
  fastify.post('/api/sso/test', moved)
}
