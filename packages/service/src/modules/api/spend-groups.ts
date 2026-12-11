import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Limit, Permission, SpendGroupConfig, SpendGroupUsage, UsageRecord } from '@routerly/shared';
import { SPEND_GROUP_METRICS } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { limitSchema } from '../budget/limit-schema.js';
import { snapshotSpendGroup } from '../budget/budget.js';
import type { LimitSnapshot } from '../budget/budget.js';
import { subtreeGroupIds } from '../budget/spend-groups.js';
import { readUsageRecords } from '../usage/usageStore.js';
import { assertIdFree, importFields, isRefusal } from './config-import.js';
import { periodWindow } from '../usage/filter.js';
import { inRouterScope } from './api.js';
import { buildSpendGroupDashboard } from './spend-group-dashboard.js';

// Same route-local helpers as experiments.ts/profiles.ts; errors follow the contract (ARCHITECTURE.md §4).

export function audit(req: FastifyRequest, action: string, result: AuditEntry['result'], details?: Record<string, unknown>): void {
  void logAudit({
    userId: req.dashUser?.id ?? 'unknown',
    email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`,
    action,
    result,
    ...(details !== undefined ? { details } : {}),
  });
}

export function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

export const fail = (status: number, error: string, message: string, path?: string) =>
  new ConfigUpdateAbort(status, { error, message, ...(path ? { fields: [{ path, message }] } : {}) });

const groupLimitSchema = limitSchema.refine(
  l => (SPEND_GROUP_METRICS as readonly string[]).includes(l.metric),
  { message: `metric must be one of: ${SPEND_GROUP_METRICS.join(', ')}`, path: ['metric'] },
);

const bodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  parentId: z.string().trim().min(1).nullable().optional(),
  routerIds: z.array(z.string().trim().min(1)).optional(),
  limits: z.array(groupLimitSchema).optional(),
});
const createSchema = bodySchema;
const patchSchema = bodySchema.partial().refine(b => Object.keys(b).length > 0, { message: 'At least one field must be provided' });

const dashboardQuerySchema = z.object({
  limit: z.string().regex(/^\d+$/, 'must be the index of a limit of the group').transform(Number).optional(),
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
});

export function invalid(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: 'validation_failed',
    message: error.issues.map(i => `${i.path.length ? i.path.join('.') : 'body'}: ${i.message}`).join('; '),
    fields: error.issues.map(i => ({ path: i.path.join('.') || 'body', message: i.message })),
  });
}

/** Everything the business rules need to hold after the change, throwing the contract error otherwise. */
async function assertValid(groups: SpendGroupConfig[], g: SpendGroupConfig): Promise<void> {
  if (groups.some(o => o.id !== g.id && o.name.toLowerCase() === g.name.toLowerCase())) {
    throw fail(409, 'spend_group_name_taken', `A spend group named "${g.name}" already exists`, 'name');
  }
  if (g.parentId) {
    if (!groups.some(o => o.id === g.parentId)) throw fail(404, 'spend_group_not_found', `Parent group "${g.parentId}" not found`, 'parentId');
    if (subtreeGroupIds(groups.map(o => (o.id === g.id ? g : o)), g.id).has(g.parentId)) {
      throw fail(422, 'spend_group_cycle', 'A group cannot be its own ancestor', 'parentId');
    }
  }
  const routers = await readConfig('routers');
  for (const id of g.routerIds) {
    const r = routers.find(x => x.id === id);
    if (!r) throw fail(404, 'router_not_found', `Router "${id}" not found`, 'routerIds');
    if (r.kind && r.kind !== 'router') throw fail(422, 'spend_group_router_unsupported', `Router "${r.name}" is a ${r.kind}: only plain routers can join a group`, 'routerIds');
    const other = groups.find(o => o.id !== g.id && o.routerIds.includes(id));
    if (other) throw fail(409, 'spend_group_router_taken', `Router "${r.name}" already belongs to group "${other.name}"`, 'routerIds');
  }
}

export const toUsage = ({ group: _g, source: _s, scope: _c, reference: _r, level: _l, user: _u, model: _m, ...u }: LimitSnapshot): SpendGroupUsage => u;

/** Adds `affectedSpendLimits`, the spend limits naming each item, for a reader allowed to see them. Nothing is cascaded. */
export async function withAffectedSpendLimits<T extends { id?: unknown }>(
  req: FastifyRequest,
  target: 'userId' | 'modelId' | 'spendGroupId',
  items: T[],
): Promise<(T & { affectedSpendLimits?: number })[]> {
  if (!req.dashUser?.permissions.includes('spend-groups:read')) return items;
  const limits = await readConfig('spendLimits');
  return items.map(item => ({ ...item, affectedSpendLimits: limits.filter(l => l[target] === item.id).length }));
}

async function withUsage(groups: SpendGroupConfig[], list: SpendGroupConfig[]) {
  const records = (await readUsageRecords()) as UsageRecord[];
  const now = new Date();
  return list.map(g => ({
    ...g,
    usage: snapshotSpendGroup(groups, g, records, now).map(toUsage),
  }));
}

export const spendGroupsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/spend-groups', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:read', reply)) return;
    const groups = await readConfig('spendGroups');
    return reply.send(await withAffectedSpendLimits(req, 'spendGroupId', await withUsage(groups, groups)));
  });

  fastify.get<{ Params: { id: string } }>('/api/spend-groups/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:read', reply)) return;
    const groups = await readConfig('spendGroups');
    const found = groups.find(g => g.id === req.params.id);
    if (!found) return reply.status(404).send({ error: 'spend_group_not_found', message: 'Spend group not found' });
    return reply.send((await withAffectedSpendLimits(req, 'spendGroupId', await withUsage(groups, [found])))[0]);
  });

  // Trend of one group (ROUT-1394): consumption over the window of one of its limits, pace and breakdowns.
  fastify.get<{ Params: { id: string } }>('/api/spend-groups/:id/dashboard', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:read', reply)) return;
    const parsed = dashboardQuerySchema.safeParse(req.query);
    if (!parsed.success) return invalid(reply, parsed.error);
    const { limit, from, to } = parsed.data;
    const bad = (path: string, message: string) => reply.status(400).send({ error: 'validation_failed', message, fields: [{ path, message }] });
    const groups = await readConfig('spendGroups');
    const group = groups.find(g => g.id === req.params.id);
    if (!group) return reply.status(404).send({ error: 'spend_group_not_found', message: 'Spend group not found' });
    const custom = from !== undefined || to !== undefined;
    if (custom && (group.limits.length || limit !== undefined)) return bad('from', 'from/to apply only to a group without limits: the window is that of the limit');
    if (custom && (from === undefined || to === undefined)) return bad(from === undefined ? 'from' : 'to', 'from and to go together');
    if (limit !== undefined && limit >= group.limits.length) return bad('limit', `The group has ${group.limits.length} limits`);
    const now = new Date();
    const range = periodWindow(custom ? 'custom' : 'monthly', from, to);
    if (custom && !(range.since < range.until)) return bad('from', 'from and to must be dates, from before to');
    // No call comes after now: the response declares the end it really read.
    range.until = new Date(Math.max(range.since.getTime(), Math.min(range.until.getTime(), now.getTime())));
    try {
      const [records, routers, experiments, instances, connections] = await Promise.all([
        readUsageRecords(), readConfig('routers'), readConfig('experiments'), readConfig('instances'), readConfig('connections'),
      ]);
      return reply.send(buildSpendGroupDashboard({
        groups, group, records: records as UsageRecord[], now, range, routers, experiments, instances, connections,
        selected: group.limits.length ? limit ?? 0 : null,
        scoped: !!req.dashUser?.routerIds,
        visible: id => inRouterScope(req, id),
        withTokens: req.dashUser?.permissions.includes('report:read') === true,
      }));
    } catch (err) {
      // A read failure is an error, never a window of zeros.
      req.log.error({ err }, 'spend group: dashboard could not be read');
      return reply.status(500).send({ error: 'usage_read_failed', message: 'Usage could not be read' });
    }
  });

  fastify.post<{ Body: unknown }>('/api/spend-groups', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    // The configuration import keeps the group id (ROUT-1316).
    const imp = importFields(req);
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);
    const d = parsed.data;
    const group: SpendGroupConfig = {
      id: imp?.id ?? randomUUID(),
      name: d.name,
      ...(d.description ? { description: d.description } : {}),
      ...(d.parentId ? { parentId: d.parentId } : {}),
      routerIds: [...new Set(d.routerIds ?? [])],
      limits: (d.limits ?? []) as Limit[],
      createdAt: new Date().toISOString(),
    };
    try {
      await updateConfig('spendGroups', async groups => {
        if (imp) assertIdFree(groups, imp.id);
        await assertValid(groups, group);
        return [...groups, group];
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'spend-group:create', 'success', { id: group.id });
    return reply.status(201).send(group);
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/spend-groups/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    const d = parsed.data;
    let updated: SpendGroupConfig | undefined;
    try {
      await updateConfig('spendGroups', async groups => {
        const current = groups.find(g => g.id === req.params.id);
        if (!current) throw fail(404, 'spend_group_not_found', 'Spend group not found');
        const { parentId: _p, description: _d, ...rest } = current;
        const parentId = d.parentId === undefined ? current.parentId : d.parentId ?? undefined;
        const description = d.description === undefined ? current.description : d.description || undefined;
        const next: SpendGroupConfig = {
          ...rest,
          ...(d.name !== undefined ? { name: d.name } : {}),
          ...(d.routerIds !== undefined ? { routerIds: [...new Set(d.routerIds)] } : {}),
          ...(d.limits !== undefined ? { limits: d.limits as Limit[] } : {}),
          ...(description ? { description } : {}),
          ...(parentId ? { parentId } : {}),
        };
        await assertValid(groups, next);
        updated = next;
        return groups.map(g => (g.id === next.id ? next : g));
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'spend-group:update', 'success', { id: req.params.id });
    return reply.send(updated);
  });

  // Deleting a group lifts its ceiling; its child groups move up to its parent so they keep the ceiling above.
  fastify.delete<{ Params: { id: string } }>('/api/spend-groups/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    try {
      await updateConfig('spendGroups', groups => {
        const found = groups.find(g => g.id === req.params.id);
        if (!found) throw fail(404, 'spend_group_not_found', 'Spend group not found');
        return groups.filter(g => g.id !== found.id).map(g => {
          if (g.parentId !== found.id) return g;
          const { parentId: _p, ...rest } = g;
          return found.parentId ? { ...rest, parentId: found.parentId } : rest;
        });
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'spend-group:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });
};
