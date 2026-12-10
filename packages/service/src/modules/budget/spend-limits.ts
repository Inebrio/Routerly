import type { SpendGroupConfig, SpendLimitConfig } from '@routerly/shared';
import { SPEND_LIMIT_METRICS } from '@routerly/shared';
import { limitSchema } from './limit-schema.js';
import { readConfig } from '../config/loader.js';

/** Rules of spend limits (ROUT-1360); the budget module owns the measuring. */

type Target = Pick<SpendLimitConfig, 'userId' | 'modelId' | 'spendGroupId'>;

/** Why this combination of targets cannot be a spend limit; null when it can. */
export function validateSpendLimitScope({ userId, modelId, spendGroupId }: Target): string | null {
  if (userId || (modelId && spendGroupId)) return null;
  if (modelId) return 'a limit on a model alone already exists: set it on the model, with the "all routers" scope';
  if (spendGroupId) return 'a limit on a group alone already exists: set it on the spend group';
  return 'set userId, or modelId together with spendGroupId';
}

/** Identity of a limit: two limits with the same (user, model, group) are the same limit. */
export function spendLimitKey({ userId, modelId, spendGroupId }: Target): string {
  return JSON.stringify([userId ?? null, modelId ?? null, spendGroupId ?? null]);
}

/** One entry of a spend limit: any metric of a group limit, on a calendar or rolling window, over all its calls. */
export const spendLimitEntrySchema = limitSchema.superRefine((l, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (!(SPEND_LIMIT_METRICS as readonly string[]).includes(l.metric)) bad('metric', `metric must be one of: ${SPEND_LIMIT_METRICS.join(', ')}`);
  if (l.windowType !== 'period' && l.windowType !== 'rolling') bad('windowType', 'windowType must be "period" or "rolling"');
  if (l.providerWindow !== undefined) bad('providerWindow', 'providerWindow does not apply to a spend limit');
  if (l.providerMaxPercent !== undefined) bad('providerMaxPercent', 'providerMaxPercent does not apply to a spend limit');
  if (l.scope !== undefined) bad('scope', 'scope does not apply to a spend limit');
  if (l.windowType === 'rolling' && l.rollingAmount !== undefined && !(Number.isInteger(l.rollingAmount) && l.rollingAmount > 0)) bad('rollingAmount', 'rollingAmount must be a positive integer');
});

/** True when the limit names a user, model or group that no longer exists: it then matches no call. */
export function spendLimitOrphan(
  { userId, modelId, spendGroupId }: Target,
  known: { users: { id: string }[]; models: { id: string }[]; groups: Pick<SpendGroupConfig, 'id'>[] },
): boolean {
  const missing = (id: string | undefined, list: { id: string }[]) => id !== undefined && !list.some(x => x.id === id);
  return missing(userId, known.users) || missing(modelId, known.models) || missing(spendGroupId, known.groups);
}

/** The limits one call falls under. `groupIds` are the router's own group and its ancestors. */
export function applicableSpendLimits(
  limits: SpendLimitConfig[],
  call: { userId?: string | undefined; modelId: string; groupIds: string[] },
): SpendLimitConfig[] {
  return limits.filter(l =>
    l.limits.length > 0
    && (!l.userId || l.userId === call.userId)
    && (!l.modelId || l.modelId === call.modelId)
    && (!l.spendGroupId || call.groupIds.includes(l.spendGroupId)));
}

/** The token's user when a spend limit names them: running out of budget is then theirs, not the whole router's. */
export async function spendLimitedUser(token?: { userId?: string }): Promise<string | undefined> {
  const userId = token?.userId;
  return userId && (await readConfig('spendLimits')).some(l => l.userId === userId) ? userId : undefined;
}
