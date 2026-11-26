import { z } from 'zod';
import { DECISION_POLICY_MODES, RANKING_ALGORITHMS, isDecisionModel, type RankingAlgorithmId, type RankingDecisionConfig, type DecisionPolicyConfig, type RoutingPolicy } from '@routerly/shared';
import { validationFailedBody } from './schemas.js';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';

export const rankingAlgorithmSchema = z.enum(RANKING_ALGORITHMS).optional();

/** Settings of the 'decision-model' ranking algorithm (ROUT-299); same shape as the call-config decision policy. */
export const rankingDecisionSchema = z.object({
  model: z.string().min(1),
  fallbackModelIds: z.array(z.string().min(1)).max(10).optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  minConfidence: z.number().min(0).max(1).optional(),
}).strict().optional();

/** Config of the `decision` routing policy (ROUT-894): the ranking decision-model settings plus a mandatory mode. */
export const decisionPolicyConfigSchema = rankingDecisionSchema.unwrap().extend({ mode: z.enum(DECISION_POLICY_MODES) }).strict();

/**
 * 'decision-model' needs a decision model, and reserves must be decision models too, without repeats.
 * Returns the message of the first problem, undefined when the choice is usable.
 */
export async function rankingDecisionError(algorithm: RankingAlgorithmId | undefined, decision: RankingDecisionConfig | undefined): Promise<string | undefined> {
  if (algorithm !== 'decision-model') return undefined;
  if (!decision) return 'rankingDecision.model is required with the decision-model ranking algorithm';
  const ids = [decision.model, ...(decision.fallbackModelIds ?? [])];
  if (new Set(ids).size !== ids.length) return 'rankingDecision: the reserve models must differ from the main model and from each other';
  const all = await listEffectiveModelsIncludingDisabled();
  for (const id of ids) {
    const m = all.find(x => x.id === id);
    if (!m) return `rankingDecision: model "${id}" not found`;
    if (!isDecisionModel(m)) return `rankingDecision: model "${id}" is not a decision model`;
  }
  return undefined;
}

type FieldsError = { error: 'validation_failed'; message: string; fields: { path: string; message: string }[] };

/**
 * Write check of the `decision` routing policies (ROUT-894), as the 400 body of the error contract. Enabled: complete
 * config and registered decision models. Disabled: only the shape of what is there. An entry identical to a stored one
 * is not checked, so a record left incomplete by a model cascade stays editable.
 */
export async function decisionPolicyFields(policies: unknown, previous?: RoutingPolicy[]): Promise<FieldsError | undefined> {
  if (!Array.isArray(policies)) return undefined;
  const stored = new Set((previous ?? []).map(p => JSON.stringify(p)));
  const fields: FieldsError['fields'] = [];
  for (const [i, p] of (policies as RoutingPolicy[]).entries()) {
    if (p?.type !== 'decision' || stored.has(JSON.stringify(p))) continue;
    const at = `policies[${i}].config`;
    const parsed = (p.enabled ? decisionPolicyConfigSchema : decisionPolicyConfigSchema.partial()).safeParse(p.config ?? {});
    if (!parsed.success) {
      fields.push(...validationFailedBody('', parsed.error, at).fields);
      continue;
    }
    if (!p.enabled) continue;
    const { model, fallbackModelIds = [] } = parsed.data as DecisionPolicyConfig;
    const all = await listEffectiveModelsIncludingDisabled();
    [model, ...fallbackModelIds].forEach((id, k, ids) => {
      const path = k === 0 ? `${at}.model` : `${at}.fallbackModelIds[${k - 1}]`;
      const found = all.find(m => m.id === id);
      if (ids.indexOf(id) !== k) fields.push({ path, message: 'the reserve models must differ from the main model and from each other' });
      else if (!found) fields.push({ path, message: `model "${id}" not found` });
      else if (!isDecisionModel(found)) fields.push({ path, message: `model "${id}" is not a decision model` });
    });
  }
  return fields.length ? { error: 'validation_failed', message: 'Invalid decision policy config', fields } : undefined;
}
