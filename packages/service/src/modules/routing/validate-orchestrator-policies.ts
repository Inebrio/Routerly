import type { RouterKind, RoutingPolicy } from '@routerly/shared';

/**
 * Policy types that score a Router candidate as a whole (weight/health/rate-limit/
 * fairness/performance/budget-remaining). Every other type (`cheapest`, `capability`,
 * `context`, `llm`, `semantic-intent`, `model-preference`) picks among a *pool of
 * models* — an Orchestrator has no models of its own to score, so those types are
 * rejected at write time instead of being silently stored and ignored.
 */
export const ORCHESTRATOR_POLICY_TYPES: RoutingPolicy['type'][] = ['health', 'rate-limit', 'fairness', 'performance', 'budget-remaining'];

/**
 * Validates a router's `policies` array at write time. Returns the 400 error
 * message and the indexes of the refused entries, or `null` when valid (or
 * `kind !== 'orchestrator'`, where every policy type is allowed, same as today).
 */
export function validateOrchestratorPolicies(kind: RouterKind, policies: RoutingPolicy[] | undefined): { message: string; indexes: number[] } | null {
  if (kind !== 'orchestrator' || !policies) return null;
  const indexes = policies.flatMap((p, i) => (ORCHESTRATOR_POLICY_TYPES.includes(p.type) ? [] : [i]));
  if (indexes.length === 0) return null;
  return {
    message: `Orchestrators only support these policy types: ${ORCHESTRATOR_POLICY_TYPES.join(', ')} (got: ${indexes.map(i => policies[i]!.type).join(', ')})`,
    indexes,
  };
}

/** 400 body (error contract) of a refused orchestrator policy list: `error` keeps the text old clients read, one `fields` entry per refused policy. */
export function orchestratorPoliciesErrorBody(refused: { message: string; indexes: number[] }) {
  return {
    error: refused.message,
    code: 'validation_failed' as const,
    fields: refused.indexes.map(i => ({ path: `policies[${i}].type`, message: 'policy type not supported by orchestrators' })),
  };
}
