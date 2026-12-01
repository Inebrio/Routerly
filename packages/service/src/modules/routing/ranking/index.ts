import { DEFAULT_RANKING_ALGORITHM, RANKING_ALGORITHMS, type RankingAlgorithmId, type RankingDecisionConfig, type RoutingCandidate, type SelectorType } from '@routerly/shared';
import type { CandidateModel } from '../policies/types.js';
import { SELECTOR_MAP, argmaxSelector } from '../selectors/index.js';
import type { ScoredCandidate, SelectorContext } from '../selectors/index.js';
import { rankWithDecisionModel, type DecisionRankEnv, type DecisionRankOutcome, type RankingDecisionCode } from './decision-model.js';

export interface RankingInput {
  scoringCandidates: CandidateModel[];
  successfulResults: { type: string; weight: number; routing: { model: string; point: number }[] }[];
  selector: SelectorType;
  selectorCtx: Omit<SelectorContext, 'allAbstained'>;
  /** Settings of the 'decision-model' algorithm and what it needs to call the model. */
  decision?: RankingDecisionConfig;
  env?: DecisionRankEnv;
}

export interface RankingOutput {
  /** Full candidate order, best first. */
  models: RoutingCandidate[];
  scored: ScoredCandidate[];
  abstained: string[];
  allAbstained: boolean;
  /** Only for 'decision-model': what the decision model did, or why the default ranked instead. */
  decision?: RankingDecisionTrace;
}

/** Trace/simulator view of a decision-model ranking. `defaultApplied` is true when the default algorithm ranked. */
export interface RankingDecisionTrace {
  model?: string;
  confidence?: number;
  defaultApplied: boolean;
  /** Why the default ranked: the decision model gave no answer ('unavailable') or was too unsure ('uncertain'). */
  reason?: 'unavailable' | 'uncertain' | 'skipped';
  /** The cause as a code the dashboard translates; `message` keeps the raw words for logs and the API. */
  code?: RankingDecisionCode;
  /** Most candidates the decision model ranks, with code 'too_many_candidates'. */
  max?: number;
  message?: string;
  attempts: DecisionRankOutcome['attempts'];
  latencyMs: number;
}

export type RankingFn = (input: RankingInput) => RankingOutput | Promise<RankingOutput>;

export interface PolicyPoints { type: string; weight: number; routing: { model: string; point: number }[] }

/**
 * Weighted mean of raw policy points (no normalisation) with abstention: a policy whose eligible
 * candidates all share one score cannot discriminate and is ignored, otherwise it would only dilute
 * the ones that do. Shared by the model ranking and by the call-configuration tier decision (ROUT-841).
 */
export function weightedPolicyMean(ids: string[], results: PolicyPoints[]): { scores: Map<string, number>; abstained: string[]; allAbstained: boolean } {
  const scoringIds = new Set(ids);
  const scoreAccumulator = new Map<string, number>();
  const weightAccumulator = new Map<string, number>();
  for (const id of ids) {
    scoreAccumulator.set(id, 0);
    weightAccumulator.set(id, 0);
  }

  const abstained: string[] = [];

  for (const { type, weight: policyWeight, routing } of results) {
    const eligible = routing.filter(r => scoringIds.has(r.model));
    const points = eligible.map(r => (typeof r.point === 'number' && !isNaN(r.point) ? r.point : 0.5));
    const min = Math.min(...points);
    const max = Math.max(...points);
    if (eligible.length === 0 || max - min < 0.0001) {
      abstained.push(type);
      continue;
    }

    for (const r of eligible) {
      const point = typeof r.point === 'number' && !isNaN(r.point) ? r.point : 0.5;
      scoreAccumulator.set(r.model, (scoreAccumulator.get(r.model) ?? 0) + point * policyWeight);
      weightAccumulator.set(r.model, (weightAccumulator.get(r.model) ?? 0) + policyWeight);
    }
  }

  const scores = new Map<string, number>();
  for (const id of ids) {
    const w = weightAccumulator.get(id) ?? 0;
    scores.set(id, w > 0 ? (scoreAccumulator.get(id) ?? 0) / w : 0.5);
  }
  // When every active policy abstained (or none were configured), no policy has a preference.
  return { scores, abstained, allAbstained: abstained.length === results.length };
}

/**
 * Current behaviour: weighted mean of the raw policy points (Phase 2), then the profile's selector.
 */
const defaultRankingSync = ({ scoringCandidates, successfulResults, selector, selectorCtx }: RankingInput): RankingOutput => {
  const { scores, abstained: abstainedPolicies, allAbstained: allPoliciesAbstained } = weightedPolicyMean(
    scoringCandidates.map(c => c.model.id),
    successfulResults,
  );

  const scored: ScoredCandidate[] = scoringCandidates.map(c => {
    const score = scores.get(c.model.id) ?? 0.5;
    return {
      model: c.model.id,
      score: +score.toFixed(4),
      ...(c.prompt ? { prompt: c.prompt } : {}),
    };
  });

  // A stale selector (profile not yet migrated, restored config) falls back to argmax instead of failing the request.
  const models = (SELECTOR_MAP[selector] ?? argmaxSelector)(scored, { ...selectorCtx, allAbstained: allPoliciesAbstained }).models;
  return { models, scored, abstained: abstainedPolicies, allAbstained: allPoliciesAbstained };
};
const defaultRanking: RankingFn = defaultRankingSync;

/**
 * The decision model arbitrates: it scores every candidate from the request and the policy results; those scores
 * go through the profile's selector like the weighted means do. No usable answer: the default ranks (never fails).
 */
const decisionModelRanking: RankingFn = async input => {
  const { scoringCandidates, successfulResults, selector, selectorCtx, decision, env } = input;
  const fallback = (d: Omit<RankingDecisionTrace, 'defaultApplied'> & { reason: 'unavailable' | 'uncertain' | 'skipped' }): RankingOutput =>
    ({ ...defaultRankingSync(input), decision: { ...d, defaultApplied: true } });
  if (!decision || !env) return fallback({ reason: 'unavailable', code: 'no_model', message: 'no decision model configured', attempts: [], latencyMs: 0 });

  // Same abstention as the default: a policy that gives every candidate one score has no preference, and shown to
  // the decision model it only drowns the policies that do (jev-latest then ranked on its own idea of the models).
  const { abstained } = weightedPolicyMean(scoringCandidates.map(c => c.model.id), successfulResults);
  const informative = successfulResults.filter(r => !abstained.includes(r.type));
  const items = scoringCandidates.map(c => ({
    id: c.model.id,
    // A policy with no entry for this candidate (no data) gives no signal: it is not turned into "fair".
    signals: informative.flatMap(r => {
      const e = r.routing.find(x => x.model === c.model.id);
      return e ? [{ name: r.type, weight: r.weight, value: e.point }] : [];
    }),
  }));
  const out = await rankWithDecisionModel(items, decision, env);
  if (!out.ok) return fallback({ reason: out.reason, ...(out.code ? { code: out.code } : {}), ...(out.max !== undefined ? { max: out.max } : {}), message: out.message, ...(out.confidence !== undefined ? { confidence: out.confidence } : {}), attempts: out.attempts, latencyMs: out.latencyMs });

  const scored: ScoredCandidate[] = scoringCandidates.map(c => ({
    model: c.model.id,
    score: +(out.scores.get(c.model.id) ?? 0.5).toFixed(4),
    ...(c.prompt ? { prompt: c.prompt } : {}),
  }));
  // The decision itself is the preference: the allAbstained rule of the default (no policy could tell) does not apply.
  const models = (SELECTOR_MAP[selector] ?? argmaxSelector)(scored, { ...selectorCtx, allAbstained: false }).models;
  return { models, scored, abstained: [], allAbstained: false, decision: { model: out.model, confidence: out.confidence, defaultApplied: false, attempts: out.attempts, latencyMs: out.latencyMs } };
};

/** Typed Record: adding an id to RANKING_ALGORITHMS fails to compile until it is implemented here. */
export const RANKING_MAP: Record<RankingAlgorithmId, RankingFn> = {
  default: defaultRanking,
  'decision-model': decisionModelRanking,
};

/**
 * Absent id -> default. Unknown id (config written by a newer build) -> default plus a warning:
 * a downgrade keeps serving instead of failing the request. Writes are validated strictly elsewhere.
 */
export function resolveRankingAlgorithm(
  id: string | undefined,
  log?: { warn: (obj: object, msg?: string) => void },
): RankingAlgorithmId {
  if (id === undefined) return DEFAULT_RANKING_ALGORITHM;
  if ((RANKING_ALGORITHMS as readonly string[]).includes(id)) return id as RankingAlgorithmId;
  log?.warn({ rankingAlgorithm: id }, 'routing: unknown ranking algorithm, falling back to default');
  return DEFAULT_RANKING_ALGORITHM;
}
