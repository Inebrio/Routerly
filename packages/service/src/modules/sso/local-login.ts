import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { readConfig, updateConfig } from '../config/loader.js'
import { getEffectiveRoles } from '../auth/roles.js'
import { logAudit } from '../audit/logger.js'
import { localLoginRisk } from './guards.js'
import { apiError, forbidden, plainError } from '../../lib/api-error.js'

/** "Only SSO" (ROUT-626): the password login can be switched off, with guards so nobody is locked out. */

export async function localLoginDisabled(): Promise<boolean> {
  return (await readConfig('settings')).localLogin === 'disabled'
}

/** The CLI wrote `localLoginRecoveredAt` straight into the file (emergency recovery): record it in the audit log once. */
export async function auditRecovery(): Promise<void> {
  if (!(await readConfig('settings')).localLoginRecoveredAt) return
  // Claimed under the lock: of two reads at once only one records it.
  let at: string | undefined
  await updateConfig('settings', (s) => {
    at = s.localLoginRecoveredAt
    if (!at) return s
    const { localLoginRecoveredAt: _gone, ...rest } = s
    return rest
  })
  if (!at) return
  void logAudit({ userId: 'cli', email: 'cli', endpoint: 'CLI auth local-login enable --recovery', action: 'auth:local_login_enabled', result: 'success', details: { recovery: true, at } })
}

export const localLoginRoutes: FastifyPluginAsync = async (fastify) => {
  // Recorded at startup and at the next password login too: nobody has to open the state for it to be audited.
  // Not awaited: a held lock outlasts Fastify's plugin timeout and would stop the startup an emergency recovery needs.
  fastify.addHook('onReady', (done) => {
    void auditRecovery().catch((err: unknown) => fastify.log.warn({ err }, 'password login recovery not audited'))
    done()
  })

  const can = (req: FastifyRequest, p: 'settings:read' | 'settings:write', reply: FastifyReply) => {
    if (req.dashUser?.permissions.includes(p)) return true
    forbidden(reply, p)
    return false
  }
  const riskNow = async () => {
    const [providers, users, roles] = await Promise.all([readConfig('ssoProviders'), readConfig('users'), readConfig('roles')])
    return localLoginRisk(providers, users, getEffectiveRoles(roles))
  }
  const state = async () => {
    const risk = await riskNow()
    return { localLogin: (await localLoginDisabled() ? 'disabled' : 'enabled') as 'enabled' | 'disabled', canDisable: !risk, ...(risk ? { reason: risk.message, reasonField: risk.field } : {}) }
  }

  fastify.get('/api/auth/local-login', async (req, reply) => {
    if (!can(req, 'settings:read', reply)) return
    await auditRecovery()
    return reply.send(await state())
  })

  fastify.put<{ Body: { localLogin?: string } }>('/api/auth/local-login', async (req, reply) => {
    if (!can(req, 'settings:write', reply)) return
    const v = req.body?.localLogin
    if (v !== 'enabled' && v !== 'disabled') return reply.status(400).send(plainError('validation_failed', 'localLogin must be "enabled" or "disabled"', [{ path: 'localLogin', message: 'enabled | disabled' }]))
    if (v === 'disabled') {
      const risk = await riskNow()
      if (risk) return reply.status(422).send(apiError(risk.variant, {}, [{ path: risk.field, message: risk.message }]))
    }
    await updateConfig('settings', (s) => ({ ...s, localLogin: v }))
    void logAudit({ userId: req.dashUser!.id, email: req.dashUser!.email, endpoint: 'PUT /api/auth/local-login', action: v === 'disabled' ? 'auth:local_login_disabled' : 'auth:local_login_enabled', result: 'success' })
    return reply.send(await state())
  })
}
