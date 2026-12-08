import { ORCHESTRATOR_POLICY_TYPES, type RouterKind, type RoutingPolicy } from '@routerly/shared';

/**
 * Validates a router's `policies` array at write time. Returns the 400 error
 * message to send, or `null` when valid (or `kind !== 'orchestrator'`, where
 * every policy type is allowed, same as today).
 */
export function validateOrchestratorPolicies(kind: RouterKind, policies: RoutingPolicy[] | undefined): string | null {
  if (kind !== 'orchestrator' || !policies) return null;
  const unsupported = policies.filter(p => !(ORCHESTRATOR_POLICY_TYPES as readonly string[]).includes(p.type)).map(p => p.type);
  if (unsupported.length === 0) return null;
  return `Orchestrators only support these policy types: ${ORCHESTRATOR_POLICY_TYPES.join(', ')} (got: ${unsupported.join(', ')})`;
}
