import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Limit, SpendLimitConfig, SpendLimitView, UsageRecord } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { spendLimitEntrySchema, spendLimitKey, spendLimitOrphan, validateSpendLimitScope } from '../budget/spend-limits.js';
import { getModelLimitStatus, modelLimits, snapshotSpendGroup, snapshotSpendLimit } from '../budget/budget.js';
import { listEffectiveModelsIncludingDisabled, listOrphanModels } from '../provider/list-effective.js';
import { readUsageRecords } from '../usage/usageStore.js';
import { audit, fail, invalid, requirePerm, toUsage } from './spend-groups.js';

// Spend limits on users and models (ROUT-1363). The budget module owns the measuring and the rules.

const target = z.string().trim().min(1).nullable().optional();
const createSchema = z.object({
  userId: target,
  modelId: target,
  spendGroupId: target,
  limits: z.array(spendLimitEntrySchema).min(1),
});
const patchSchema = createSchema.partial().refine(b => Object.keys(b).length > 0, { message: 'At least one field must be provided' });

const TARGETS = ['userId', 'modelId', 'spendGroupId'] as const;
type Targets = Pick<SpendLimitConfig, typeof TARGETS[number]>;
const querySchema = z.object({
  view: z.literal('all').optional(),
  userId: z.string().optional(),
  modelId: z.string().optional(),
  spendGroupId: z.string().optional(),
});

const notFound = () => fail(404, 'spend_limit_not_found', 'Spend limit not found');

/**
 * Scope, then existence of the targets that are new or changed (so an orphan stays editable), then uniqueness.
 * Runs under the config lock, so two writers cannot both take the same triple.
 */
async function assertValid(all: SpendLimitConfig[], next: SpendLimitConfig, before: Targets = {}): Promise<void> {
  const scope = validateSpendLimitScope(next);
  if (scope) {
    const path = next.userId ? 'userId' : next.modelId ? 'modelId' : next.spendGroupId ? 'spendGroupId' : 'userId';
    throw fail(422, 'spend_limit_scope_invalid', scope, path);
  }
  const added = (k: keyof Targets) => (next[k] !== before[k] ? next[k] : undefined);
  const userId = added('userId');
  if (userId && !(await readConfig('users')).some(u => u.id === userId)) throw fail(404, 'user_not_found', 'User not found', 'userId');
  const modelId = added('modelId');
  if (modelId && !(await readConfig('instances')).some(m => m.id === modelId)) throw fail(404, 'model_not_found', `Model "${modelId}" not found`, 'modelId');
  const groupId = added('spendGroupId');
  if (groupId && !(await readConfig('spendGroups')).some(g => g.id === groupId)) throw fail(404, 'spend_group_not_found', `Spend group "${groupId}" not found`, 'spendGroupId');
  if (all.some(o => o.id !== next.id && spendLimitKey(o) === spendLimitKey(next))) {
    throw fail(409, 'spend_limit_duplicate', 'A limit on this user, model and group already exists');
  }
}

/** The entries with their consumption: spend limits, plus group ceilings and global model limits for `all`. */
async function views(limits: SpendLimitConfig[], all?: { models: boolean }): Promise<SpendLimitView[]> {
  const groups = await readConfig('spendGroups');
  const capped = all ? groups.filter(g => g.limits.length) : [];
  if (!limits.length && !capped.length && !all?.models) return [];
  const [users, instances, effective, orphans] = await Promise.all([
    readConfig('users'), readConfig('instances'), listEffectiveModelsIncludingDisabled(), listOrphanModels(),
  ]);
  const globalModels = (all?.models ? effective : [])
    .map(model => ({ model, limits: modelLimits(model).filter(l => l.scope === 'global') }))
    .filter(m => m.limits.length);
  if (!limits.length && !capped.length && !globalModels.length) return [];
  // the usage log is read once per request
  const records = (await readUsageRecords()) as UsageRecord[];
  const now = new Date();
  const names = new Map([...effective, ...orphans].map(m => [m.id, m.name]));
  const groupName = new Map(groups.map(g => [g.id, g.name]));

  const spend = limits.map((l): SpendLimitView => {
    const orphan = spendLimitOrphan(l, { users, models: instances, groups });
    const userEmail = users.find(u => u.id === l.userId)?.email;
    const modelName = l.modelId ? names.get(l.modelId) : undefined;
    const spendGroupName = l.spendGroupId ? groupName.get(l.spendGroupId) : undefined;
    return {
      origin: 'limit',
      ...l,
      ...(userEmail ? { userEmail } : {}),
      ...(modelName ? { modelName } : {}),
      ...(spendGroupName ? { spendGroupName } : {}),
      usage: orphan ? [] : snapshotSpendLimit(groups, l, records, now).map(toUsage),
      orphan,
    };
  });
  const ceilings = capped.map((g): SpendLimitView => ({
    origin: 'group', id: g.id, spendGroupId: g.id, spendGroupName: g.name, limits: g.limits,
    usage: snapshotSpendGroup(groups, g, records, now).map(toUsage), orphan: false, createdAt: g.createdAt,
  }));
  const models = await Promise.all(globalModels.map(async ({ model, limits: own }): Promise<SpendLimitView> => ({
    origin: 'model', id: model.id, modelId: model.id, modelName: model.name, limits: own,
    usage: (await getModelLimitStatus(model, own, records)).map(toUsage), orphan: false,
  })));
  return [...spend, ...ceilings, ...models];
}

export const spendLimitsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/spend-limits', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:read', reply)) return;
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) return invalid(reply, parsed.error);
    const { view, ...filters } = parsed.data;
    const list = await views(
      await readConfig('spendLimits'),
      view ? { models: req.dashUser!.permissions.includes('model:read') } : undefined,
    );
    return reply.send(list.filter(e => TARGETS.every(k => filters[k] === undefined || e[k] === filters[k])));
  });

  fastify.get<{ Params: { id: string } }>('/api/spend-limits/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:read', reply)) return;
    const found = (await readConfig('spendLimits')).find(l => l.id === req.params.id);
    if (!found) return reply.status(404).send({ error: 'spend_limit_not_found', message: 'Spend limit not found' });
    return reply.send((await views([found]))[0]);
  });

  /** One write on the file: contract errors to the client, an audit entry on success. */
  async function write(req: FastifyRequest, reply: FastifyReply, action: string, change: (all: SpendLimitConfig[]) => Promise<{ all: SpendLimitConfig[]; saved: SpendLimitConfig }>) {
    let saved: SpendLimitConfig | undefined;
    try {
      await updateConfig('spendLimits', async current => {
        const result = await change(current);
        saved = result.saved;
        return result.all;
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, action, 'success', { id: saved!.id });
    if (action === 'spend-limit:delete') return reply.status(204).send();
    return reply.status(action === 'spend-limit:create' ? 201 : 200).send(saved);
  }

  fastify.post<{ Body: unknown }>('/api/spend-limits', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    const d = parsed.data;
    const limit: SpendLimitConfig = {
      id: randomUUID(),
      ...(d.userId ? { userId: d.userId } : {}),
      ...(d.modelId ? { modelId: d.modelId } : {}),
      ...(d.spendGroupId ? { spendGroupId: d.spendGroupId } : {}),
      limits: d.limits as Limit[],
      createdAt: new Date().toISOString(),
    };
    return write(req, reply, 'spend-limit:create', async all => {
      await assertValid(all, limit);
      return { all: [...all, limit], saved: limit };
    });
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/spend-limits/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, parsed.error);
    const d = parsed.data;
    return write(req, reply, 'spend-limit:update', async all => {
      const current = all.find(l => l.id === req.params.id);
      if (!current) throw notFound();
      const next: SpendLimitConfig = { ...current, ...(d.limits ? { limits: d.limits as Limit[] } : {}) };
      for (const k of TARGETS) {
        const value = d[k];
        if (value === null) delete next[k];
        else if (value !== undefined) next[k] = value;
      }
      await assertValid(all, next, current);
      return { all: all.map(l => (l.id === next.id ? next : l)), saved: next };
    });
  });

  fastify.delete<{ Params: { id: string } }>('/api/spend-limits/:id', async (req, reply) => {
    if (!requirePerm(req, 'spend-groups:manage', reply)) return;
    return write(req, reply, 'spend-limit:delete', async all => {
      const found = all.find(l => l.id === req.params.id);
      if (!found) throw notFound();
      return { all: all.filter(l => l.id !== found.id), saved: found };
    });
  });
};
