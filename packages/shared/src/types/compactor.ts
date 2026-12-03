/**
 * Compactor contract types (ROUT-729).
 *
 * The compactor sizes the request against the model of each attempt, after
 * routing. It is separate from the optimizers, which run once before routing.
 * Shared holds only wire/config types; the runtime lives in the service.
 */

import type { OptimizerClass } from './optimizers.js';

/** When the compactor acts. An absent compactor behaves as `never`. */
export type CompactorMode = 'never' | 'if-needed' | 'over-threshold' | 'always';

export const COMPACTOR_POLICY_IDS = ['clear-tool-results', 'condense', 'llm-summary', 'truncate-oldest'] as const;

export type CompactorPolicyId = (typeof COMPACTOR_POLICY_IDS)[number];

export interface CompactorPolicyStep {
  id: CompactorPolicyId;
  enabled: boolean;
  /** Recent turns/results the policy leaves untouched. */
  keep?: number;
}

export interface CompactorConfig {
  /** Off keeps the saved block but the router runs as if it had no compactor (ROUT-926). Required. */
  enabled: boolean;
  /** Skip an attempt whose model cannot hold the request. Default true, also when the router has no compactor. */
  contextCheck?: boolean;
  mode: CompactorMode;
  /** Percent of the context window to aim for, 10..100. Default 80. */
  targetPercent?: number;
  /** Model used by `llm-summary`. Required, and must exist in the config models, only when that policy is enabled. */
  summaryModelId?: string;
  /** Ordered, no duplicate ids. List order = execution order. */
  policies: CompactorPolicyStep[];
}

export interface CompactorPolicyMeta {
  label: string;
  klass: OptimizerClass;
  description: string;
}

/** The built-in compactor policies, as dashboard, CLI and docs see them. */
export const COMPACTOR_CATALOG: Record<CompactorPolicyId, CompactorPolicyMeta> = {
  'clear-tool-results': {
    label: 'Clear tool results',
    klass: 'recoverable',
    description: 'Replaces the content of old tool results with a short stub. The agent can run the tool again.',
  },
  condense: {
    label: 'Condense',
    klass: 'recoverable',
    description: 'Condenses old turns into a compact form and keeps the recent ones intact.',
  },
  'llm-summary': {
    label: 'LLM summary',
    klass: 'lossy',
    description: 'Summarizes the oldest turns with a model. Costs one extra call, cached for the session.',
  },
  'truncate-oldest': {
    label: 'Truncate oldest',
    klass: 'lossy',
    description: 'Drops the oldest turns until the request fits the target.',
  },
};

/** The compactor config when it is switched on, otherwise undefined: the one reader every runtime path uses (ROUT-926). */
export function activeCompactor(cfg: CompactorConfig | null | undefined): CompactorConfig | undefined {
  return cfg?.enabled === true ? cfg : undefined;
}

/** What the compactor did to one attempt. Recorded on the completion's usage record. */
export interface CompactorCallStat {
  modelId: string;
  contextWindow: number;
  target: number;
  tokensBefore: number;
  tokensAfter: number;
  outcome: 'fits' | 'compacted' | 'target-missed' | 'skipped' | 'unchecked' | 'disabled';
  steps: {
    id: CompactorPolicyId;
    outcome: 'applied' | 'noop' | 'skipped-class' /* stored records only, no longer produced (ROUT-866) */ | 'failed';
    tokensBefore: number;
    tokensAfter: number;
    cached?: boolean;
  }[];
  summary?: { modelId: string; costUsd: number; cached: boolean; inputTokens: number; outputTokens: number };
}

/** Config of the `context` routing policy (RoutingPolicy.config when type === 'context'). */
export interface ContextPolicyConfig {
  /** Let an over-window request stay a candidate when the router compactor can shrink it. Default false. */
  allowCompaction?: boolean;
  /** Estimated tokens / window above which the model is excluded even with compaction. Must be > 1. Default 2. */
  feasibilityRatio?: number;
  /** Point given to a model that needs compaction, 0..1. Default 0.8. */
  compactScore?: number;
}

export const CONTEXT_POLICY_DEFAULTS = { feasibilityRatio: 2, compactScore: 0.8 } as const;
