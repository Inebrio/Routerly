import { z } from 'zod';
import { RANKING_ALGORITHMS, isDecisionModel, type RankingAlgorithmId, type RankingDecisionConfig } from '@routerly/shared';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';

export const rankingAlgorithmSchema = z.enum(RANKING_ALGORITHMS).optional();

/** Settings of the 'decision-model' ranking algorithm (ROUT-299); same shape as the call-config decision policy. */
export const rankingDecisionSchema = z.object({
  model: z.string().min(1),
  fallbackModelIds: z.array(z.string().min(1)).max(10).optional(),
  timeoutMs: z.number().int().min(500).max(120_000).optional(),
  minConfidence: z.number().min(0).max(1).optional(),
}).strict().optional();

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
