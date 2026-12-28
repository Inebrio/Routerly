import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  API_TOKEN_MAX_DAYS,
  type AccessToken,
  type Permission,
  type TokenAudience,
  type TokenErrorCode,
} from '@routerly/shared'
import { readConfig, updateConfig, ConfigUpdateAbort } from '../config/loader.js'
import { ALL_PERMISSIONS } from '../auth/roles.js'
import { logAudit } from '../audit/logger.js'
import { mintToken } from './tokens.js'
import { apiError } from '../../lib/api-error.js'

const DAY_MS = 86_400_000

/** Error contract of the management API: `{ error: <code>, message, fields? }`. */
function fail(reply: FastifyReply, status: number, error: TokenErrorCode, message: string, fields?: Array<{ path: string; message: string }>) {
  return reply.status(status).send({ error, message, ...(fields ? { fields } : {}) })
}

const audit = (req: FastifyRequest, action: string, details: Record<string, unknown>, result: 'success' | 'forbidden' = 'success') =>
  void logAudit({
    userId: req.dashUser!.id, email: req.dashUser!.email,
    endpoint: `${req.method} ${req.url}`, action, result, details,
  })

export const tokenForbidden = (reply: FastifyReply) => reply.status(403).send(apiError('token_forbidden_for_api_token'))

const auditForbidden = (req: FastifyRequest) =>
  audit(req, 'access_token:forbidden', { tokenId: req.authVia!.tokenId }, 'forbidden')

/**
 * Second check, inside every handler that writes credentials: a caller signed in with a token is
 * refused there too, whatever the access rules of the route said. True when the 403 has been sent.
 */
export function refuseTokenCaller(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!req.authVia?.tokenId) return false
  auditForbidden(req)
  tokenForbidden(reply)
  return true
}

/**
 * Same check for a change that only shows inside a config write (access that needs no credential, or
 * a credential with no expiry): a token caller aborts the write.
 */
export function abortTokenCaller(req: FastifyRequest, message: string): void {
  if (!req.authVia?.tokenId) return
  auditForbidden(req)
  // No `params`: the sentence is the caller's own, so a client shows it as it is.
  throw new ConfigUpdateAbort(403, { error: 'token_forbidden_for_api_token', message })
}

/**
 * A credential a token caller issues ends no later than the caller's own token; an earlier end is
 * kept. Sessions, and tokens without an end, keep what was asked. Every route that hands out a
 * credential goes through here or through `extendedExpiry`.
 */
export function limitExpiry<T extends { expiresAt?: string }>(req: FastifyRequest, credential: T): T {
  const limit = req.tokenExpiresAt
  if (!limit || (credential.expiresAt && Date.parse(credential.expiresAt) <= Date.parse(limit))) return credential
  return { ...credential, expiresAt: limit }
}

/**
 * New end of an existing credential (`undefined` = none). A token caller may keep or shorten it, and
 * push it no further than its own end.
 */
export function extendedExpiry(req: FastifyRequest, current: string | undefined, requested: string | undefined): string | undefined {
  const time = (end: string | undefined) => (end ? Date.parse(end) : Infinity)
  if (time(requested) <= time(current)) return requested
  const allowed = limitExpiry(req, { ...(requested ? { expiresAt: requested } : {}) }).expiresAt
  return time(allowed) < time(current) ? current : allowed
}

const createSchema = z.object({
  name: z.string().trim().min(1).max(60),
  audience: z.enum(['mcp', 'api']),
  expiresAt: z.string().datetime().optional(),
  permissions: z.array(z.enum(ALL_PERMISSIONS as [string, ...string[]])).min(1).max(200).optional(),
}).strict()

const view = ({ tokenHash: _h, ...rest }: AccessToken) => rest

/**
 * Personal access tokens of the signed-in user: list, create, revoke. One set
 * of routes for both audiences. Mounted inside apiRoutes so the auth
 * preHandler applies. A token acts as its owner, so these routes need no
 * permission of their own, like the rest of `/api/me`.
 */
export const accessTokenRoutes: FastifyPluginAsync = async (fastify) => {
  const list = async (req: FastifyRequest, reply: FastifyReply, audience?: TokenAudience) => {
    if (refuseTokenCaller(req, reply)) return reply
    const user = (await readConfig('users')).find((u) => u.id === req.dashUser!.id)
    if (!user) return fail(reply, 404, 'user_not_found', 'User not found')
    return reply.send((user.accessTokens ?? []).filter((t) => !audience || t.audience === audience).map(view))
  }

  const create = async (req: FastifyRequest, reply: FastifyReply, body: unknown) => {
    if (refuseTokenCaller(req, reply)) return reply
    const parsed = createSchema.safeParse(body)
    if (!parsed.success) {
      return fail(reply, 400, 'validation_error', 'Invalid token request',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })))
    }
    const { name, audience, expiresAt, permissions } = parsed.data
    const exp = expiresAt ? new Date(expiresAt).getTime() : undefined
    if (exp !== undefined && exp <= Date.now()) return fail(reply, 422, 'token_expiry_past', 'The expiry date must be in the future', [{ path: 'expiresAt', message: 'in the past' }])
    if (audience === 'api') {
      if (exp === undefined) return fail(reply, 422, 'token_expiry_required', 'An API token needs an expiry date', [{ path: 'expiresAt', message: 'required' }])
      if (exp > Date.now() + API_TOKEN_MAX_DAYS * DAY_MS) {
        return fail(reply, 422, 'token_expiry_too_far', `The expiry date must be within ${API_TOKEN_MAX_DAYS} days`, [{ path: 'expiresAt', message: `max ${API_TOKEN_MAX_DAYS} days` }])
      }
      if (!permissions) return fail(reply, 400, 'validation_error', 'An API token needs a permission scope', [{ path: 'permissions', message: 'required' }])
    }
    const held = req.dashUser!.permissions
    const excess = (permissions ?? []).filter((p) => !held.includes(p as Permission))
    if (excess.length > 0) {
      return fail(reply, 403, 'token_scope_exceeds_owner', `Cannot grant permissions you do not hold: ${excess.join(', ')}`,
        excess.map((p) => ({ path: 'permissions', message: p })))
    }

    const { raw, token } = mintToken({ name, audience, expiresAt, permissions: permissions as Permission[] | undefined })
    try {
      await updateConfig('users', (users) => {
        const user = users.find((u) => u.id === req.dashUser!.id)
        if (!user) throw new ConfigUpdateAbort(404, null)
        if ((user.accessTokens ?? []).some((t) => t.name.toLowerCase() === name.toLowerCase())) throw new ConfigUpdateAbort(409, null)
        return users.map((u) => (u === user ? { ...u, accessTokens: [...(u.accessTokens ?? []), token] } : u))
      })
    } catch (err) {
      if (err instanceof ConfigUpdateAbort && err.status === 404) return fail(reply, 404, 'user_not_found', 'User not found')
      if (err instanceof ConfigUpdateAbort && err.status === 409) return fail(reply, 409, 'token_name_taken', `A token named "${name}" already exists`, [{ path: 'name', message: 'taken' }])
      throw err
    }
    audit(req, 'access_token:create', { tokenId: token.id, name, audience, expiresAt, permissions })
    // The raw value is returned once, here; only its hash is stored.
    return reply.status(201).send({ ...view(token), token: raw })
  }

  const revoke = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, audience?: TokenAudience) => {
    if (refuseTokenCaller(req, reply)) return reply
    try {
      await updateConfig('users', (users) => {
        const user = users.find((u) => u.id === req.dashUser!.id)
        if (!user) throw new ConfigUpdateAbort(404, 'user')
        const match = (t: AccessToken) => t.id === req.params.id && (!audience || t.audience === audience)
        if (!(user.accessTokens ?? []).some(match)) throw new ConfigUpdateAbort(404, 'token')
        return users.map((u) => (u === user ? { ...u, accessTokens: (u.accessTokens ?? []).filter((t) => !match(t)) } : u))
      })
    } catch (err) {
      if (err instanceof ConfigUpdateAbort) {
        return err.body === 'user' ? fail(reply, 404, 'user_not_found', 'User not found') : fail(reply, 404, 'token_not_found', 'Token not found')
      }
      throw err
    }
    audit(req, 'access_token:revoke', { tokenId: req.params.id })
    return reply.status(204).send()
  }

  fastify.get('/api/me/access-tokens', (req, reply) => list(req, reply))
  fastify.post<{ Body: unknown }>('/api/me/access-tokens', (req, reply) => create(req, reply, req.body))
  fastify.delete<{ Params: { id: string } }>('/api/me/access-tokens/:id', (req, reply) => revoke(req, reply))

  // Deprecated aliases for the pre-0.6.1 MCP token routes (same handlers, audience fixed to 'mcp').
  // Removal tracked in QUALITY-DEBT.md.
  fastify.get('/api/me/mcp-tokens', (req, reply) => list(req, reply, 'mcp'))
  fastify.post<{ Body: Record<string, unknown> }>('/api/me/mcp-tokens', (req, reply) =>
    create(req, reply, { ...(req.body && typeof req.body === 'object' ? req.body : {}), audience: 'mcp' }))
  fastify.delete<{ Params: { id: string } }>('/api/me/mcp-tokens/:id', (req, reply) => revoke(req, reply, 'mcp'))
}
