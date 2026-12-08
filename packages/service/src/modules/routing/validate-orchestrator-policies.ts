import { ORCHESTRATOR_POLICY_TYPES, type RouterKind, type RoutingPolicy } from '@routerly/shared';

/**
 * Validates a router's `policies` array at write time. Returns the 400 error
 * message and the indexes of the refused entries, or `null` when valid (or
 * `kind !== 'orchestrator'`, where every policy type is allowed, same as today).
 */
export function validateOrchestratorPolicies(kind: RouterKind, policies: RoutingPolicy[] | undefined): { message: string; indexes: number[] } | null {
  if (kind !== 'orchestrator' || !policies) return null;
  const indexes = policies.flatMap((p, i) => ((ORCHESTRATOR_POLICY_TYPES as readonly string[]).includes(p.type) ? [] : [i]));
  if (indexes.length === 0) return null;
  return {
    message: `Orchestrators only support these policy types: ${ORCHESTRATOR_POLICY_TYPES.join(', ')} (got: ${indexes.map(i => policies[i]!.type).join(', ')})`,
    indexes,
  };
}
