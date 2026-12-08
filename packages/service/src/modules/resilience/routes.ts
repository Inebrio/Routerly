import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Permission, ResilienceKey } from '@routerly/shared';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { getResilienceStore } from './index.js';
import { markHealthReset } from './health-reset.js';
import { readConfig } from '../config/loader.js';
import { validationFailedBody } from '../api/schemas.js';
import { saveProviderLimits } from './limits-file.js';

// ── Route-local auth helpers (mirrors api.ts/connections.ts; no shared route-helper module exists) ──

function audit(req: FastifyRequest, action: string, result: AuditEntry['result'], details?: Record<string, unknown>): void {
  void logAudit({
    userId: req.dashUser?.id ?? 'unknown',
    email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`,
    action,
    result,
    ...(details !== undefined ? { details } : {}),
  });
}

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

const resetBodySchema = z.object({
  level: z.enum(['connection', 'model']).optional(),
  id: z.string().optional(),
  /** Also end the provider-limit pauses of the connection's models (ROUT-1277); only with level connection. */
  includeModels: z.boolean().optional(),
}).refine(
  (body) => (body.level === undefined) === (body.id === undefined),
  { message: 'level and id must both be provided together, or both omitted' },
).refine(
  (body) => !body.includeModels || body.level === 'connection',
  { message: 'includeModels is only valid with level connection', path: ['includeModels'] },
);

/** GET /api/resilience — contributed to API_ROUTES by resilienceModule.register() (index.ts). */
export async function getResilienceHandler(request: unknown, reply: unknown): Promise<unknown> {
  const req = request as FastifyRequest;
  const rep = reply as FastifyReply;
  if (!requirePerm(req, 'resilience:read', rep)) return;

  const store = getResilienceStore();
  // Defensive only: register() always calls setResilienceStore() before any request is served
  // (dependsOn: { api } + the kernel's real start order guarantee this in production).
  if (!store) return rep.status(500).send({ error: 'resilience store unavailable' });

  return rep.send(store.snapshot());
}

/** POST /api/resilience/reset — contributed to API_ROUTES by resilienceModule.register() (index.ts). */
export async function resetResilienceHandler(request: unknown, reply: unknown): Promise<unknown> {
  const req = request as FastifyRequest;
  const rep = reply as FastifyReply;
  if (!requirePerm(req, 'resilience:manage', rep)) return;

  const parsed = resetBodySchema.safeParse(req.body);
  if (!parsed.success) return rep.status(400).send(validationFailedBody('Invalid resilience reset body', parsed.error));

  const store = getResilienceStore();
  if (!store) return rep.status(500).send({ error: 'resilience store unavailable' });

  const { level, id, includeModels } = parsed.data;
  const key: ResilienceKey | undefined = level !== undefined && id !== undefined ? { level, id } : undefined;
  store.reset(key);
  markHealthReset(key);
  // Only the limit pause of each model ends: a lockout or breaker of another cause on the same model stays.
  const modelIds = includeModels && key
    ? (await readConfig('instances'))
        .filter((m) => m.connectionId === key.id)
        .map((m) => m.id)
        .filter((mid) => store.clearCooldown({ level: 'model', id: mid }))
        .sort()
    : undefined;
  await saveProviderLimits(); // on disk now: a restart right after the reset must not bring the pause back
  if (modelIds) {
    audit(req, 'resilience:reset', 'success', { key, modelIds });
    return rep.send({ ok: true, modelIds });
  }
  audit(req, 'resilience:reset', 'success', key ? { key } : { key: 'all' });
  return rep.send({ ok: true });
}
